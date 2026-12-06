// Websites that skip the VPN, and the other addresses they load from.

/**
 * Many sites send their videos, pictures and live data from other
 * addresses than their own: YouTube's videos come from googlevideo.com,
 * Netflix's from nflxvideo.net. Skipping only "youtube.com" left the videos
 * (the part that matters) in the VPN. These go with the site, both ways
 * where a site has several names. Only addresses that belong to the site
 * itself are listed, not shared ones (like googleapis.com) that would take
 * other sites out of the VPN too.
 */
const COMPANIONS: Record<string, string[]> = {
  "youtube.com": ["youtu.be", "googlevideo.com", "ytimg.com", "ggpht.com", "youtube-nocookie.com", "youtubei.googleapis.com"],
  "youtu.be": ["youtube.com", "googlevideo.com", "ytimg.com", "ggpht.com"],
  "netflix.com": ["netflix.net", "nflxvideo.net", "nflximg.net", "nflxext.com", "nflxso.net"],
  "twitch.tv": ["ttvnw.net", "jtvnw.net", "twitchcdn.net", "twitchsvc.net", "ext-twitch.tv"],
  "discord.com": ["discord.gg", "discordapp.com", "discordapp.net", "discord.media", "discordcdn.com"],
  "discord.gg": ["discord.com", "discordapp.com", "discordapp.net", "discord.media"],
  "discordapp.com": ["discord.com", "discord.gg", "discordapp.net", "discord.media"],
  "roblox.com": ["rbxcdn.com", "rbx.com"],
  "spotify.com": ["scdn.co", "spotifycdn.com", "pscdn.co"],
  "tiktok.com": ["tiktokcdn.com", "tiktokcdn-us.com", "tiktokv.com", "ttwstatic.com", "ibyteimg.com"],
  "instagram.com": ["cdninstagram.com"],
  "facebook.com": ["fbcdn.net", "facebook.net", "fbsbx.com"],
  "whatsapp.com": ["whatsapp.net"],
  "minecraft.net": ["mojang.com", "minecraftservices.com", "minecraft-services.net"],
  "steampowered.com": ["steamcommunity.com", "steamstatic.com", "steamcontent.com", "steamserver.net"],
  "steamcommunity.com": ["steampowered.com", "steamstatic.com"],
  "epicgames.com": ["epicgames.dev", "unrealengine.com"],
  "x.com": ["twitter.com", "twimg.com", "t.co"],
  "twitter.com": ["x.com", "twimg.com", "t.co"],
  "reddit.com": ["redd.it", "redditmedia.com", "redditstatic.com"],
  "disneyplus.com": ["disney-plus.net", "dssott.com", "bamgrid.com", "disneystreaming.com"],
  "primevideo.com": ["aiv-cdn.net", "aiv-delivery.net", "pv-cdn.net"],
  "hulu.com": ["huluim.com", "hulustream.com"],
  "bbc.co.uk": ["bbc.com", "bbci.co.uk"],
  "paypal.com": ["paypalobjects.com"],
  "zoom.us": ["zoom.com"],
};

/** The other addresses `site` loads from ("m.youtube.com" counts as youtube.com); none for most sites. */
export function companionsOf(site: string): string[] {
  for (const [name, extra] of Object.entries(COMPANIONS)) {
    if (site === name || site.endsWith(`.${name}`)) return extra.filter((d) => d !== site);
  }
  return [];
}

/**
 * The skipped sites with the addresses they load from, the person's own
 * first and each once, at most `max` (what the background service takes).
 */
export function withCompanions(sites: string[], max: number): string[] {
  const all = [...sites];
  for (const site of sites) for (const extra of companionsOf(site)) if (!all.includes(extra)) all.push(extra);
  return all.slice(0, max);
}
