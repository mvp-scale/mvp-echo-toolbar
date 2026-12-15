/**
 * The renderer's view of the off switches. The table is app/main/switches.js;
 * main resolves it and the preload exposes the names that are off. Read at the
 * moment of use. No preload (tests) means everything is on.
 */
export function switchOn(name: string): boolean {
  const off: string[] | undefined = (globalThis as any).window?.electronAPI?.switchesOff;
  return !off?.includes(name);
}
