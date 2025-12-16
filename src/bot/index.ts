import { Client, GatewayIntentBits, Partials, Events, PermissionFlagsBits } from "discord.js";
import { db, guilds, guildConfigs, protectionSettings, commandConfigs } from "../db";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { handleCommand } from "./commands";
import { handleGuildMemberAdd } from "./events/guildMemberAdd";
import { startBotServer } from "./server";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildModeration,
  ],
  partials: [Partials.Channel, Partials.Message],
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Bot is ready! Logged in as ${c.user.tag}`);
  console.log(`Serving ${c.guilds.cache.size} guilds`);
  
  startBotServer(3001);
  
  for (const [guildId, guild] of c.guilds.cache) {
    await syncGuild(guild);
  }
});

async function syncGuild(guild: any) {
  try {
    const existingGuild = await db.query.guilds.findFirst({
      where: eq(guilds.id, guild.id),
    });

    if (!existingGuild) {
      await db.insert(guilds).values({
        id: guild.id,
        name: guild.name,
        icon: guild.iconURL(),
        ownerId: guild.ownerId,
      });

      await db.insert(guildConfigs).values({
        id: nanoid(),
        guildId: guild.id,
      });

      await db.insert(protectionSettings).values({
        id: nanoid(),
        guildId: guild.id,
      });

      const defaultCommands = ["timeout", "ban", "kick", "warn", "mute", "unmute"];
      for (const cmd of defaultCommands) {
        await db.insert(commandConfigs).values({
          id: nanoid(),
          guildId: guild.id,
          commandName: cmd,
        });
      }
    } else {
      await db.update(guilds)
        .set({ name: guild.name, icon: guild.iconURL(), updatedAt: new Date() })
        .where(eq(guilds.id, guild.id));
    }
  } catch (error) {
    console.error(`Error syncing guild ${guild.id}:`, error);
  }
}

client.on(Events.GuildCreate, async (guild) => {
  console.log(`Joined new guild: ${guild.name}`);
  await syncGuild(guild);
});

client.on(Events.GuildMemberAdd, async (member) => {
  await handleGuildMemberAdd(member, db);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  if (message.guild) {
    await handleCommand(message, client, db);
  }
});

export async function getUserGuilds(discordId: string) {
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

export { client };

client.login(process.env.DISCORD_BOT_TOKEN);
