#!/usr/bin/env node
// One blinking ASCII character on the line: | / - \   Run: node listening-inline.js   (Ctrl+C to stop)
// Draws at the cursor, erases with one backspace, words land in front of it. Pure ASCII, any terminal.
const SPIN = ['|', '/', '-', '\\'];
const WORDS = 'hello there how are you today I would like to schedule a meeting'.split(' ');
let tick = 0, shown = false;
process.stdout.write(process.platform === 'win32' ? 'C:\\work> ' : 'corey@server:~$ ');
const timer = setInterval(() => {
  if (shown) process.stdout.write('\b \b');
  if (tick % 6 === 0 && tick / 6 < WORDS.length) process.stdout.write(WORDS[tick / 6] + ' ');
  process.stdout.write(SPIN[tick % 4]); shown = true; tick++;
}, 160);
process.on('SIGINT', () => { clearInterval(timer); if (shown) process.stdout.write('\b \b'); process.stdout.write('\n'); process.exit(0); });
