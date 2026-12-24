import type { LocationGeocodedAddress } from "expo-location";

function joinDistinct(parts: ReadonlyArray<string | null | undefined>): string | null {
  const distinct = new Set(parts.map((part) => part?.trim()).filter((part) => !!part));
  return distinct.size > 0 ? [...distinct].join(", ") : null;
}

export function describePlace(address: LocationGeocodedAddress): {
  readonly placeName: string | null;
  readonly nearestAddress: string | null;
} {
  const street = [address.streetNumber, address.street].filter(Boolean).join(" ") || address.name;
  const region = [address.region, address.postalCode].filter(Boolean).join(" ");
  return {
    placeName: joinDistinct([
      address.city ?? address.district ?? address.subregion,
      address.region ?? address.country,
    ]),
    nearestAddress: joinDistinct([street, address.city, region, address.country]),
  };
}
