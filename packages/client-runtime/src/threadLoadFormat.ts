const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Numbers for the per-thread load badge; clients wrap them in their own translated copy. */
export function formatThreadLoadCores(cores: number): string {
  return cores.toFixed(1);
}

/** MB under 1 GB, GB with one decimal under 10 GB and none from there. */
export function formatThreadLoadMemory(bytes: number): string {
  const megabytes = Math.round(bytes / MIB);
  if (megabytes < 1024) return `${megabytes} MB`;
  const gigabytes = (bytes / GIB).toFixed(1);
  return Number(gigabytes) < 10 ? `${gigabytes} GB` : `${Math.round(bytes / GIB)} GB`;
}

/** Whole dollars from $10, one decimal below. */
export function formatThreadLoadUsd(usd: number): string {
  const dollars = usd.toFixed(1);
  return Number(dollars) < 10 ? `$${dollars}` : `$${Math.round(usd)}`;
}
