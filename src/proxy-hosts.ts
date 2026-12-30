/** Which addresses are Discord's. Kept apart from proxy.ts, which installs the proxy when it is imported. */
const DISCORD_HOST = /(^|\.)(discord\.com|discord\.gg|discordapp\.com|discordapp\.net)$/

export function isDiscordUrl(url: string): boolean {
  try {
    return DISCORD_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}
