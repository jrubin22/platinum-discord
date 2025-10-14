import 'dotenv/config';
import { REST, Routes, SlashCommandBuilder } from 'discord.js';

const commands = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist (Spotify/YouTube/search).')
    .addStringOption(o => o.setName('query').setDescription('URL or search terms').setRequired(true)),
  new SlashCommandBuilder().setName('skip').setDescription('Skip current track.'),
  new SlashCommandBuilder().setName('stop').setDescription('Stop and clear the queue.'),
  new SlashCommandBuilder().setName('queue').setDescription('Show the queue.'),
  new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle the queue.')
].map(c => c.toJSON());

async function main() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  const app = await rest.get(Routes.oauth2CurrentApplication());
  await rest.put(
    Routes.applicationGuildCommands(app.id, process.env.GUILD_ID),
    { body: commands }
  );
  console.log('✅ Slash commands registered successfully.');
}

main().catch(err => {
  console.error('❌ Failed to register commands:', err);
  process.exitCode = 1;
});
