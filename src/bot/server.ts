import { createServer } from "http";
import { client } from "./index";
import { db, verificationCodes } from "../db";
import { eq, and } from "drizzle-orm";
import { nanoid } from "nanoid";
import { randomBytes } from "crypto";
import { PermissionFlagsBits } from "discord.js";

const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const MAX_REQUESTS = 3;
const RATE_LIMIT_WINDOW = 5 * 60 * 1000;

function generateSecureCode(): string {
  const bytes = randomBytes(6);
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i % 6] % chars.length];
  }
  return code;
}

function checkRateLimit(username: string): { allowed: boolean; retryAfter?: number } {
  const now = Date.now();
  const key = username.toLowerCase();
  const entry = rateLimitMap.get(key);

  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW });
    return { allowed: true };
  }

  if (entry.count >= MAX_REQUESTS) {
    return { allowed: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
  }

  entry.count++;
  return { allowed: true };
}

async function sendVerificationCode(discordUsername: string): Promise<{ success: boolean; message: string }> {
  try {
    const rateLimit = checkRateLimit(discordUsername);
    if (!rateLimit.allowed) {
      return {
        success: false,
        message: `تم تجاوز الحد المسموح. حاول مرة أخرى بعد ${rateLimit.retryAfter} ثانية.`
      };
    }

    console.log(`[SEARCH] Looking for user: ${discordUsername}`);
    console.log(`[GUILDS] Bot is in ${client.guilds.cache.size} guilds`);

    let targetUser = null;
    const searchTerm = discordUsername.toLowerCase();

    // البحث الأول: في cache المستخدمين
    const users = client.users.cache;
    for (const [id, user] of users) {
      if (user.username.toLowerCase() === searchTerm) {
        console.log(`[FOUND] User found in cache: ${user.username} (${user.id})`);
        targetUser = user;
        break;
      }
    }

    // البحث الثاني: في جميع السيرفرات المشتركة
    if (!targetUser) {
      console.log(`[SEARCH] Searching in guilds...`);
      const allGuilds = client.guilds.cache;
      for (const [guildId, guild] of allGuilds) {
        try {
          console.log(`[SEARCH] Fetching members from guild: ${guild.name}`);
          const members = await guild.members.fetch({ limit: 1000 });
          console.log(`[SEARCH] Guild ${guild.name} has ${members.size} members`);
          
          for (const [memberId, member] of members) {
            const memberUsername = member.user.username.toLowerCase();
            const memberDisplayName = member.displayName.toLowerCase();
            const memberGlobalName = (member.user.globalName || "").toLowerCase();
            const memberNickname = (member.nickname || "").toLowerCase();
            
            // البحث بـ username أو display name أو global name أو nickname
            if (memberUsername === searchTerm || 
                memberDisplayName === searchTerm || 
                memberGlobalName === searchTerm ||
                memberNickname === searchTerm ||
                memberUsername.includes(searchTerm) ||
                memberDisplayName.includes(searchTerm) ||
                memberGlobalName.includes(searchTerm)) {
              console.log(`[FOUND] User found in guild ${guild.name}: ${member.user.username} / ${member.displayName} (${member.user.id})`);
              targetUser = member.user;
              break;
            }
          }
          if (targetUser) break;
        } catch (e) {
          console.error(`[ERROR] Failed to fetch members from guild ${guildId}:`, e);
          continue;
        }
      }
    }

    if (!targetUser) {
      console.log(`[NOT_FOUND] User ${discordUsername} not found in any guild`);
      return { success: false, message: "لم يتم العثور على المستخدم. تأكد من إدخال اسم المستخدم الصحيح (username) وليس الاسم المعروض. يمكنك معرفته من إعدادات حسابك في ديسكورد." };
    }

    console.log(`[SUCCESS] Found user: ${targetUser.username} (${targetUser.id})`);

    await db.update(verificationCodes)
      .set({ used: true })
      .where(and(
        eq(verificationCodes.discordUsername, discordUsername.toLowerCase()),
        eq(verificationCodes.used, false)
      ));

    const code = generateSecureCode();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await db.insert(verificationCodes).values({
      id: nanoid(),
      discordUsername: discordUsername.toLowerCase(),
      discordId: targetUser.id,
      code,
      expiresAt,
    });

    await targetUser.send({
      embeds: [{
        title: "🔐 رمز التحقق",
        description: `رمز التحقق الخاص بك هو:\n\n**${code}**\n\nهذا الرمز صالح لمدة 10 دقائق.`,
        color: 0x5865F2,
        timestamp: new Date().toISOString(),
      }]
    });

    return { success: true, message: "تم إرسال رمز التحقق إلى رسائلك الخاصة." };
  } catch (error: any) {
    console.error("Error sending verification code:", error);
    if (error.code === 50007) {
      return { success: false, message: "لا يمكن إرسال رسالة خاصة. تأكد أن الرسائل الخاصة مفتوحة." };
    }
    return { success: false, message: "حدث خطأ أثناء إرسال رمز التحقق." };
  }
}

async function getUserGuilds(discordId: string) {
  const userGuilds: any[] = [];
  
  for (const [guildId, guild] of client.guilds.cache) {
    try {
      const member = await guild.members.fetch(discordId).catch(() => null);
      if (member && member.permissions.has(PermissionFlagsBits.Administrator)) {
        userGuilds.push({
          id: guild.id,
          name: guild.name,
          icon: guild.iconURL({ size: 128 }),
          memberCount: guild.memberCount,
        });
      }
    } catch (e) {
      continue;
    }
  }

  return userGuilds;
}

export function startBotServer(port: number = 3001) {
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");

    if (req.method === "POST" && req.url === "/verify-send-code") {
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", async () => {
        try {
          const { username } = JSON.parse(body);
          const result = await sendVerificationCode(username);
          res.writeHead(200);
          res.end(JSON.stringify(result));
        } catch (error) {
          res.writeHead(500);
          res.end(JSON.stringify({ success: false, message: "خطأ في المعالجة" }));
        }
      });
    } else if (req.method === "POST" && req.url === "/get-user-guilds") {
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", async () => {
        try {
          const { discordId } = JSON.parse(body);
          const guilds = await getUserGuilds(discordId);
          res.writeHead(200);
          res.end(JSON.stringify({ success: true, guilds }));
        } catch (error) {
          res.writeHead(500);
          res.end(JSON.stringify({ success: false, message: "خطأ في المعالجة" }));
        }
      });
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });

  server.listen(port, () => {
    console.log(`Bot server running on port ${port}`);
  });
}
