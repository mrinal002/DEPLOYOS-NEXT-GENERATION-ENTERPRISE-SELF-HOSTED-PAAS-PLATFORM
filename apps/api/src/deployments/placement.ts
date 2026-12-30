export type ServerLoad = { id: string; memoryMb: number; reservedMb: number };
/** Memory kept for the operating system and DeployOS itself. */
export const SYSTEM_RESERVE_MB = 512;
/** Picks the server with the most free memory, which spreads replicas across servers when there are several. */
export function chooseServer(servers: ServerLoad[], needMb: number): ServerLoad | null {
  const free = (s: ServerLoad) => s.memoryMb - SYSTEM_RESERVE_MB - s.reservedMb;
  return (
    servers.filter((s) => free(s) >= needMb).sort((a, b) => free(b) - free(a) || a.id.localeCompare(b.id))[0] ?? null
  );
}
