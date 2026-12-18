/** The files Help and Debug point at, as main writes them (`app:get-paths`). */
export interface AppPaths { config: string; log: string }

export async function askAppPaths(): Promise<AppPaths> {
  try {
    const reply = await (window as any).electron?.ipcRenderer?.invoke('app:get-paths');
    return { config: String(reply?.config ?? ''), log: String(reply?.log ?? '') };
  } catch {
    return { config: '', log: '' };
  }
}
