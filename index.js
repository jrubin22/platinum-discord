// index.js
import 'dotenv/config';
import '@discord-player/ffmpeg'; // remove if you have system ffmpeg
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  ChannelType,
  PermissionsBitField,
  EmbedBuilder
} from 'discord.js';

import {
  joinVoiceChannel,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  NoSubscriberBehavior,
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  entersState,
  generateDependencyReport
} from '@discordjs/voice';

import yts from 'yt-search';
import ytdlp from 'yt-dlp-exec';
import { Readable } from 'node:stream';
import fetch from 'node-fetch';

// ---- Debug / env ----
process.on('unhandledRejection', (r) => console.log('[UNHANDLED]', r));
process.on('uncaughtException', (e) => console.log('[UNCAUGHT]', e));
console.log(generateDependencyReport());

const {
  DISCORD_TOKEN,
  GUILD_ID,
  YT_COOKIE,
  SPOTIFY_CLIENT_ID,
  SPOTIFY_CLIENT_SECRET
} = process.env;

if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) {
  console.warn('[WARN] Missing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET in .env — Spotify URL accuracy will not work.');
}

// ---- Small utils ----
const isHttpUrl = (u) => { try { const url = new URL(u); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; } };
const cleanInput = (s='') => String(s).trim().replace(/^<|>$/g, '');
const normalizeYouTubeUrl = (u) => u ? u.replace(/^http:\/\//i, 'https://').replace(/^https?:\/\/youtube\.com/i, 'https://www.youtube.com') : null;
const toWatchUrl = (idOrUrl) => {
  const raw = cleanInput(idOrUrl);
  try { const u = new URL(raw); return u.protocol.startsWith('http') ? u.href : null; }
  catch { if (/^www\./i.test(raw)) return `https://${raw}`; if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return `https://www.youtube.com/watch?v=${raw}`; return null; }
};
const secs = (ms) => Math.round(Number(ms || 0) / 1000);
const durClose = (a, b, tol = 6) => Math.abs(a - b) <= tol; // within ±6s

async function streamWithYtDlp(url) {
  const proc = ytdlp.exec(url, {
    output: '-',
    format: 'bestaudio[acodec=opus]/bestaudio',
    quiet: true,
    limitRate: '2M',
    ...(YT_COOKIE ? { addHeader: [`cookie:${YT_COOKIE}`] } : {})
  }, { stdio: ['ignore', 'pipe', 'ignore'] });

  return Readable.from(proc.stdout);
}

// --- YouTube search helpers (scoring) ---
const normalizeText = (s='') => s.toLowerCase().replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim();

function scoreCandidate(video, wanted) {
  // wanted: { title, artist, durationSec }
  const t = normalizeText(video.title || '');
  const channel = normalizeText(video.author?.name || video.author || '');
  const targetTitle = normalizeText(wanted.title || '');
  const targetArtist = normalizeText(wanted.artist || '');
  const d = Number(video.seconds ?? 0);

  let score = 0;

  // Title/artist presence
  if (t.includes(targetTitle)) score += 4;
  if (t.startsWith(targetTitle)) score += 2;
  if (t.includes(targetArtist)) score += 3;

  // Prefer official / topic / audio
  if (/official/i.test(t)) score += 1;
  if (channel.endsWith('- topic')) score += 4;
  if (/audio|lyrics/.test(t)) score += 1;

  // Penalize bad variants
  if (/karaoke|instrumental|sped up|nightcore|8d/.test(t)) score -= 4;
  if (/live|cover/.test(t)) score -= 2;

  // Duration closeness
  if (wanted.durationSec) {
    if (durClose(d, wanted.durationSec, 3)) score += 6;
    else if (durClose(d, wanted.durationSec, 6)) score += 4;
    else if (durClose(d, wanted.durationSec, 10)) score += 2;
    else score -= 2;
  }

  return score;
}

async function findBestYouTubeForTrack({ title, artist, durationSec }) {
  // Build strong queries
  const base = `${artist} - ${title}`;
  const variants = [
    base,
    `"${title}" ${artist}`,
    `${base} audio`,
    `${base} lyrics`,
    `${base} topic`
  ];

  let best = null;
  for (const q of variants) {
    const res = await yts.search(q);
    const vids = (res?.videos ?? []).filter(v => v.url || v.videoId);
    vids.sort((a, b) => scoreCandidate(b, { title, artist, durationSec }) - scoreCandidate(a, { title, artist, durationSec }));
    if (vids[0]) {
      const candidate = vids[0];
      const candidateUrl = candidate.url || (candidate.videoId ? `https://www.youtube.com/watch?v=${candidate.videoId}` : null);
      if (candidateUrl) {
        // Short-circuit if the top hit is very good (topic and close duration)
        const good = (normalizeText(candidate.author?.name || '').endsWith('- topic') && durClose(Number(candidate.seconds || 0), durationSec, 6));
        best = { url: normalizeYouTubeUrl(candidateUrl), title: candidate.title, author: candidate.author?.name || '', seconds: Number(candidate.seconds || 0) };
        if (good) break;
      }
    }
  }
  return best;
}

// ---- Spotify helpers ----
const SPOTIFY_RE = /https?:\/\/open\.spotify\.com\/(track|album|playlist)\/([A-Za-z0-9]+)(?:[/?].*)?$/i;

async function spotifyClientCredentialsToken() {
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) return null;
  const auth = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!r.ok) throw new Error(`Spotify token failed: ${r.status}`);
  const json = await r.json();
  return json.access_token;
}

async function getSpotifyTrack(token, id) {
  const r = await fetch(`https://api.spotify.com/v1/tracks/${id}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!r.ok) throw new Error(`Spotify track fetch failed: ${r.status}`);
  return r.json();
}

async function getSpotifyPlaylistTracks(token, id) {
  let url = `https://api.spotify.com/v1/playlists/${id}/tracks?limit=100`;
  const items = [];
  while (url) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Spotify playlist fetch failed: ${r.status}`);
    const j = await r.json();
    for (const it of j.items || []) {
      if (it.track && it.track.type === 'track') items.push(it.track);
    }
    url = j.next;
  }
  return items;
}

async function getSpotifyAlbumTracks(token, id) {
  let url = `https://api.spotify.com/v1/albums/${id}/tracks?limit=50`;
  const items = [];
  while (url) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Spotify album fetch failed: ${r.status}`);
    const j = await r.json();
    for (const it of j.items || []) {
      // Album tracks do not include full external_ids; fetch track detail for ISRC/duration
      items.push(it);
    }
    url = j.next;
  }
  // hydrate with track details
  const detailed = [];
  for (const t of items) {
    const tr = await fetch(`https://api.spotify.com/v1/tracks/${t.id}`, { headers: { Authorization: `Bearer ${token}` } });
    if (tr.ok) detailed.push(await tr.json());
  }
  return detailed;
}

function spotifyArtistsToString(artists) {
  return (artists || []).map(a => a.name).join(', ');
}

async function resolveSpotifyUrlToPlayableTracks(spotifyUrl) {
  const m = SPOTIFY_RE.exec(spotifyUrl);
  if (!m) return null;
  const [, kind, id] = m;
  const token = await spotifyClientCredentialsToken();

  let tracks = [];
  if (kind.toLowerCase() === 'track') {
    tracks = [await getSpotifyTrack(token, id)];
  } else if (kind.toLowerCase() === 'playlist') {
    tracks = await getSpotifyPlaylistTracks(token, id);
  } else if (kind.toLowerCase() === 'album') {
    tracks = await getSpotifyAlbumTracks(token, id);
  }

  // Map Spotify tracks -> best matching YouTube URLs
  const result = [];
  for (const t of tracks) {
    const artistStr = spotifyArtistsToString(t.artists || []);
    const info = {
      title: t.name,
      artist: artistStr,
      durationSec: secs(t.duration_ms)
      // ISRC is available at t.external_ids?.isrc (could be used with YT Music APIs; not essential here)
    };
    const best = await findBestYouTubeForTrack(info);
    if (best?.url) {
      result.push({
        url: best.url,
        title: best.title || `${info.artist} - ${info.title}`,
        author: best.author || info.artist,
        durationSec: Number(best.seconds || info.durationSec)
      });
    } else {
      // fallback: plain query to at least try something
      result.push({
        url: null,
        title: `${info.artist} - ${info.title}`,
        author: info.artist,
        durationSec: info.durationSec
      });
    }
  }
  return result;
}

// ---- Discord client ----
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages],
  partials: [Partials.Channel]
});
client.once(Events.ClientReady, () => console.log(`✅ Logged in as ${client.user.tag}`));

// ---- Per-guild sessions (one AudioPlayer; real queue) ----
/** Track: { url, title, author, durationSec, requestedBy } */
const sessions = new Map();
function getSession(guild) {
  let s = sessions.get(guild.id);
  if (!s) {
    const audioPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    s = { guildId: guild.id, audioPlayer, queue: [], current: null, textChannel: null };
    audioPlayer.on(AudioPlayerStatus.Idle, () => playNext(s).catch(err => {
      console.error('[playNext idle] error', err);
      s.textChannel?.send(`⚠️ Error starting next track: ${err.message || err}`).catch(() => {});
    }));
    audioPlayer.on('error', (e) => {
      console.error('[AudioPlayer error]', e);
      s.textChannel?.send(`⚠️ Player error: ${e.message || e}`).catch(() => {});
      playNext(s).catch(() => {});
    });
    sessions.set(guild.id, s);
  }
  return s;
}
function nowPlayingEmbed(track) {
  return new EmbedBuilder()
    .setTitle('🎶 Now Playing')
    .setDescription(track.url ? `[${track.title}](${track.url})` : track.title)
    .addFields(
      { name: 'Author', value: track.author || 'Unknown', inline: true },
      { name: 'Requested by', value: track.requestedBy?.toString?.() || 'Unknown', inline: true },
      { name: 'Duration', value: track.durationSec ? fmtTime(track.durationSec) : 'Live', inline: true }
    );
}
const fmtTime = (sec) => { sec = Math.max(0, Math.floor(sec)); const h = Math.floor(sec/3600), m = Math.floor((sec%3600)/60), s = sec%60; return h ? `${h}:${m.toString().padStart(2,'0')}:${s.toString().padStart(2,'0')}` : `${m}:${s.toString().padStart(2,'0')}`; };

async function ensureVoiceConnection(interaction, session) {
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const vch = member.voice.channel;
  if (!vch || vch.type !== ChannelType.GuildVoice) throw new Error('Join a voice channel first.');
  const me = interaction.guild.members.me;
  const perms = vch.permissionsFor(me);
  if (!perms?.has(PermissionsBitField.Flags.Connect) || !perms?.has(PermissionsBitField.Flags.Speak)) {
    throw new Error(`I can’t connect/speak in ${vch.name}.`);
  }

  let conn = getVoiceConnection(interaction.guild.id);
  if (!conn) {
    conn = joinVoiceChannel({
      channelId: vch.id,
      guildId: interaction.guild.id,
      adapterCreator: interaction.guild.voiceAdapterCreator,
      selfDeaf: true,
      // Disable DAVE unless @snazzah/davey is installed
      daveEncryption: false
    });
    await entersState(conn, VoiceConnectionStatus.Ready, 20_000);
    conn.subscribe(session.audioPlayer);
  } else {
    if (conn.joinConfig.channelId !== vch.id) {
      conn.destroy();
      return ensureVoiceConnection(interaction, session);
    }
    conn.subscribe(session.audioPlayer);
  }
}

async function playNext(session) {
  if (session.audioPlayer.state.status === AudioPlayerStatus.Playing) return;
  const next = session.queue.shift();
  session.current = next || null;
  if (!next) return;

  if (!next.url) {
    session.textChannel?.send(`⚠️ Couldn’t resolve a playable source for **${next.title}**.`).catch(() => {});
    // try the next one
    return playNext(session);
  }

  const stream = await streamWithYtDlp(next.url);
  const resource = createAudioResource(stream, { inputType: StreamType.Arbitrary });
  session.audioPlayer.play(resource);
  session.textChannel?.send({ embeds: [nowPlayingEmbed(next)] }).catch(() => {});
}

// ---- Commands ----
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (!interaction.inGuild() || interaction.guildId !== GUILD_ID) {
    await interaction.reply({ content: '🚫 This bot only works in the authorized server.', ephemeral: true });
    return;
  }

  const { commandName } = interaction;
  const session = getSession(interaction.guild);
  session.textChannel = interaction.channel;

  try {
    if (commandName === 'play') {
      const raw = interaction.options.getString('query', true);
      const q = cleanInput(raw);
      await interaction.deferReply();

      await ensureVoiceConnection(interaction, session);

      // --- Branch 1: Spotify URL → resolve precisely to YT and enqueue all tracks ---
      const sp = SPOTIFY_RE.exec(q);
      if (sp) {
        const all = await resolveSpotifyUrlToPlayableTracks(q);
        if (!all || !all.length) {
          await interaction.editReply(`No playable tracks found for that Spotify link.`);
          return;
        }
        for (const tr of all) {
          session.queue.push({ ...tr, requestedBy: interaction.user });
        }
        const addedMsg = all.length === 1 ? `**${all[0].title}**` : `${all.length} tracks`;
        if (session.audioPlayer.state.status !== AudioPlayerStatus.Playing) {
          await playNext(session);
          await interaction.editReply(`▶️ Now playing: ${addedMsg}`);
        } else {
          await interaction.editReply(`➕ Queued ${addedMsg}`);
        }
        return;
      }

      // --- Branch 2: YouTube URL → normalize and play ---
      if (/youtu\.be|youtube\.com/i.test(q) && isHttpUrl(q)) {
        const url = normalizeYouTubeUrl(toWatchUrl(q));
        if (!url) { await interaction.editReply('Could not understand that YouTube link.'); return; }

        // Grab minimal metadata via yt-search (nice embed)
        let meta = null;
        try {
          const id = new URL(url).searchParams.get('v');
          if (id) {
            const r = await yts({ videoId: id });
            meta = { title: r?.title || 'YouTube Video', author: r?.author?.name || 'Unknown', durationSec: Number(r?.seconds || 0) };
          }
        } catch {}
        session.queue.push({ url, title: meta?.title || 'YouTube Video', author: meta?.author || 'Unknown', durationSec: meta?.durationSec || 0, requestedBy: interaction.user });

        if (session.audioPlayer.state.status !== AudioPlayerStatus.Playing) {
          await playNext(session);
          await interaction.editReply(`▶️ Now playing: **${meta?.title || url}**`);
        } else {
          await interaction.editReply(`➕ Queued **${meta?.title || url}**`);
        }
        return;
      }

      // --- Branch 3: Plain text → YT search using our scorer ---
      const best = await findBestYouTubeForTrack({ title: q, artist: '', durationSec: 0 });
      if (!best?.url) {
        await interaction.editReply(`No YouTube results for: \`${q}\``);
        return;
      }
      session.queue.push({ url: best.url, title: best.title || q, author: best.author || '', durationSec: Number(best.seconds || 0), requestedBy: interaction.user });

      if (session.audioPlayer.state.status !== AudioPlayerStatus.Playing) {
        await playNext(session);
        await interaction.editReply(`▶️ Now playing: **${best.title || q}**`);
      } else {
        await interaction.editReply(`➕ Queued **${best.title || q}**`);
      }
    }

    else if (commandName === 'skip') {
      if (session.audioPlayer.state.status !== AudioPlayerStatus.Playing) {
        await interaction.reply({ content: 'Nothing is playing.', ephemeral: true });
        return;
      }
      session.audioPlayer.stop(true);
      await interaction.reply('⏭️ Skipped.');
    }

    else if (commandName === 'stop') {
      session.queue.length = 0;
      session.audioPlayer.stop(true);
      getVoiceConnection(interaction.guild.id)?.destroy();
      await interaction.reply('⏹️ Stopped, cleared the queue, and left the channel.');
    }

    else if (commandName === 'queue') {
      const lines = session.queue.slice(0, 10).map((t, i) => `${i + 1}. ${t.title} (${t.durationSec ? fmtTime(t.durationSec) : 'Live'})`);
      if (!lines.length) { await interaction.reply({ content: 'Queue is empty.', ephemeral: true }); return; }
      await interaction.reply(`**Up Next**:\n${lines.join('\n')}${session.queue.length > 10 ? `\n…and ${session.queue.length - 10} more.` : ''}`);
    }

    else if (commandName === 'shuffle') {
      if (session.queue.length < 2) { await interaction.reply({ content: 'Need at least 2 tracks to shuffle.', ephemeral: true }); return; }
      for (let i = session.queue.length - 1; i > 0; --i) { const j = Math.floor(Math.random() * (i + 1)); [session.queue[i], session.queue[j]] = [session.queue[j], session.queue[i]]; }
      await interaction.reply('🔀 Shuffled the queue.');
    }
  } catch (err) {
    console.error(err);
    const msg = err?.message ?? 'Something went wrong.';
    if (interaction.deferred || interaction.replied) await interaction.followUp({ content: `Error: ${msg}`, ephemeral: true });
    else await interaction.reply({ content: `Error: ${msg}`, ephemeral: true });
  }
});

// ---- Login ----
client.login(DISCORD_TOKEN);
