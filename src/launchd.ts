import { homedir } from 'os'
import { join } from 'path'

export const LABEL = 'com.claude-discord.bridge'

export function plistPath(home: string = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`)
}

export function logPath(home: string = homedir()): string {
  return join(home, 'Library', 'Logs', 'claude-discord', 'bridge.log')
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** LaunchAgent that runs `claude-discord bridge` at login and restarts it if it exits. */
export function plistText(o: { program: string[]; env: Record<string, string>; log: string; workingDirectory: string }): string {
  const args = o.program.map((a) => `    <string>${esc(a)}</string>`).join('\n')
  const env = Object.entries(o.env)
    .map(([k, v]) => `    <key>${esc(k)}</key>\n    <string>${esc(v)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>WorkingDirectory</key>
  <string>${esc(o.workingDirectory)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(o.log)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(o.log)}</string>
</dict>
</plist>
`
}
