/**
 * Consistent hashing (Karger et al., 1997) in the style of ketama: each router
 * gets `vnodes` points on a 32-bit circle, and an account belongs to the first
 * point at or after the hash of its id, wrapping around at the top.
 *
 * Why not `hash(account) mod n`? Because when a router joins or leaves, n
 * changes and almost every account moves to a different router (n/(n+1) of
 * them). On the ring, only the accounts on the arcs next to the new or missing
 * router's points move: about 1/n of them. Many points per router (virtual
 * nodes) keep the arcs small and the shares even.
 *
 * Points are placed by the router's name (SERVER_ID), not its per-process
 * instance id, so a router that restarts gets its old arcs back.
 */
import { createHash } from "node:crypto";

const POINTS_PER_DIGEST = 4; // an MD5 digest is 16 bytes: four 32-bit points

export class HashRing {
  readonly nodes: readonly string[];
  private readonly points: Uint32Array;
  private readonly owners: string[];

  constructor(
    nodes: Iterable<string>,
    readonly vnodes = 160,
  ) {
    this.nodes = [...new Set(nodes)].sort();
    const entries: [number, string][] = [];
    for (const node of this.nodes) {
      for (let i = 0; i < Math.ceil(vnodes / POINTS_PER_DIGEST); i++) {
        const digest = createHash("md5").update(`${node}-${i}`).digest();
        for (let j = 0; j < POINTS_PER_DIGEST; j++) entries.push([digest.readUInt32LE(j * 4), node]);
      }
    }
    // Ties (vanishingly rare) are broken by name, so every process builds the same ring.
    entries.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    this.points = Uint32Array.from(entries, (entry) => entry[0]);
    this.owners = entries.map((entry) => entry[1]);
  }

  /** Position of a key on the circle. */
  static hash(key: string): number {
    return createHash("md5").update(key).digest().readUInt32LE(0);
  }

  /** The node that owns `key`, or null on an empty ring. */
  lookup(key: string): string | null {
    if (this.points.length === 0) return null;
    const position = HashRing.hash(key);
    let low = 0;
    let high = this.points.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.points[middle] < position) low = middle + 1;
      else high = middle;
    }
    return this.owners[low === this.points.length ? 0 : low];
  }

  /** Whether this ring has exactly these nodes. */
  hasNodes(nodes: Iterable<string>): boolean {
    const other = [...new Set(nodes)].sort();
    return other.length === this.nodes.length && other.every((node, i) => node === this.nodes[i]);
  }
}
