/** The files Help and Debug point at, as main writes them (`app:get-paths`). */
export interface AppPaths { config: string; log: string; logging?: boolean }

export async function askAppPaths(): Promise<AppPaths> {
  try {
    const reply = await (window as any).electron?.ipcRenderer?.invoke('app:get-paths');
    return { config: String(reply?.config ?? ''), log: String(reply?.log ?? ''), logging: reply?.logging === true };
  } catch {
    return { config: '', log: '' };
  }
}
