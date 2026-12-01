import type { Criteria, Listing } from "./domain.ts";
import type { LocationArea } from "./location.ts";

// Continuations are opaque to callers. The adapter owns authentication, URL
// validation, pacing and conversion to listings; missing evidence stays unknown.
export interface Source {
  search(
    term: string,
    criteria: Criteria,
    locationId: string | undefined,
    next: string | null,
    signal?: AbortSignal,
  ): Promise<{
    listings: Listing[];
    next: string | null;
    total: number | null;
  }>;
  detail(id: string, signal?: AbortSignal): Promise<Listing>;
  image(url: string, signal?: AbortSignal): Promise<string>;
  locations(
    name: string,
    signal?: AbortSignal,
  ): Promise<
    {
      id: string;
      name: string;
      requiresConfirmation?: boolean;
      area?: LocationArea;
    }[]
  >;
}
