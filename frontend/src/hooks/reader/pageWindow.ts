import type { BookManifest } from '@/lib/types';

const GAP = 16;
const MiB = 1024 * 1024;

interface PageBudget {
  bytes: number;
  concurrency: number;
  neighbors: number;
}

export function pageBudget(): PageBudget {
  const device = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean };
  };
  const constrained = (device.deviceMemory ?? 4) <= 2;
  return {
    bytes: (constrained ? 24 : 64) * MiB,
    concurrency: constrained ? 1 : 2,
    neighbors: device.connection?.saveData ? 0 : constrained ? 1 : 2,
  };
}

export function displayWidth(width: number, available: number, zoom: number): number {
  return Math.round(Math.min(available, Math.max(width * 1.35, 860)) * zoom);
}

// The image API caches two PDF raster sizes. CBZ always serves the original.
export function rasterWidth(width: number, dpr: number): number {
  return width * dpr > 1400 ? 2000 : 1200;
}

export function decodedBytes(manifest: BookManifest, index: number, raster: number): number {
  const section = manifest.sections[index];
  const width = section.width || 612;
  const pixels = manifest.format === 'cbz' ? width : raster;
  return 4 * pixels * Math.ceil(pixels * (section.height || 792) / width);
}

// One prefix index for the entire document. DOM slots only exist inside the window.
export class PageWindow {
  readonly widths: Float64Array;
  readonly heights: Float64Array;
  readonly tops: Float64Array;
  readonly maxWidth: number;

  constructor(manifest: BookManifest, available: number, zoom: number, textWidth?: number) {
    const { sections } = manifest;
    this.widths = new Float64Array(sections.length);
    this.heights = new Float64Array(sections.length);
    this.tops = new Float64Array(sections.length + 1);
    let widest = 0;
    for (let i = 0; i < sections.length; i++) {
      const width = sections[i].width || 612;
      const displayed = textWidth ?? displayWidth(width, available, zoom);
      this.widths[i] = displayed;
      this.heights[i] = displayed * (sections[i].height || 792) / width;
      widest = Math.max(widest, displayed);
    }
    this.maxWidth = widest;
    this.reindex(0);
  }

  get height() {
    return Math.max(0, this.tops[this.heights.length] - GAP);
  }

  reindex(start: number) {
    for (let i = start; i < this.heights.length; i++) {
      this.tops[i + 1] = this.tops[i] + this.heights[i] + GAP;
    }
  }

  pageAt(y: number): number {
    let low = 0;
    let high = this.heights.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (this.tops[mid] <= y) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  range(top: number, bottom: number, manifest: BookManifest, dpr: number,
    budget: PageBudget) {
    let first = this.pageAt(top);
    if (first + 1 < this.heights.length && top >= this.tops[first] + this.heights[first]) {
      first++;
    }
    let last = Math.max(first, this.pageAt(bottom));
    const cost = (i: number) => decodedBytes(manifest, i, rasterWidth(this.widths[i], dpr));
    let remaining = budget.bytes;
    for (let i = first; i <= last; i++) remaining -= cost(i);
    // Visible pages always win, even for an oversized original. Spend the spare
    // budget on contiguous neighbors only, preferring the next page.
    let neighbors = budget.neighbors;
    if (neighbors && last + 1 < this.heights.length && cost(last + 1) <= remaining) {
      remaining -= cost(++last);
      neighbors--;
    }
    if (neighbors && first > 0 && cost(first - 1) <= remaining) first--;
    return { first, last };
  }
}
