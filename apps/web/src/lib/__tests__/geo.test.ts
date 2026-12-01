import { describe, it, expect } from "vitest";
import { haversineDistance, isWithinRadius } from "@/lib/geo";

const DALLAS = { lat: 32.7767, lon: -96.797 };
const AUSTIN = { lat: 30.2672, lon: -97.7431 };

describe("geofence math", () => {
    it("same point is 0 m away and inside any radius", () => {
        expect(haversineDistance(DALLAS.lat, DALLAS.lon, DALLAS.lat, DALLAS.lon)).toBe(0);
        expect(isWithinRadius(DALLAS.lat, DALLAS.lon, DALLAS.lat, DALLAS.lon, 10)).toBe(true);
    });

    it("Dallas → Austin is about 293 km", () => {
        const km = haversineDistance(DALLAS.lat, DALLAS.lon, AUSTIN.lat, AUSTIN.lon) / 1000;
        expect(km).toBeGreaterThan(290);
        expect(km).toBeLessThan(296);
    });

    it("is symmetric", () => {
        const a = haversineDistance(DALLAS.lat, DALLAS.lon, AUSTIN.lat, AUSTIN.lon);
        const b = haversineDistance(AUSTIN.lat, AUSTIN.lon, DALLAS.lat, DALLAS.lon);
        expect(a).toBeCloseTo(b, 6);
    });

    // ~0.0009° of latitude ≈ 100 m. A worker in the store's parking lot vs across the street.
    it("100 m geofence: 90 m away is in, 110 m away is out", () => {
        const deg = (m: number) => m / 111_195;
        expect(isWithinRadius(DALLAS.lat + deg(90), DALLAS.lon, DALLAS.lat, DALLAS.lon, 100)).toBe(true);
        expect(isWithinRadius(DALLAS.lat + deg(110), DALLAS.lon, DALLAS.lat, DALLAS.lon, 100)).toBe(false);
    });

    it("treats the exact boundary as inside", () => {
        const d = haversineDistance(DALLAS.lat + 0.001, DALLAS.lon, DALLAS.lat, DALLAS.lon);
        expect(isWithinRadius(DALLAS.lat + 0.001, DALLAS.lon, DALLAS.lat, DALLAS.lon, d)).toBe(true);
    });

    it("garbage coordinates are never inside the fence", () => {
        expect(isWithinRadius(NaN, NaN, DALLAS.lat, DALLAS.lon, 100)).toBe(false);
        expect(isWithinRadius(Number("abc"), DALLAS.lon, DALLAS.lat, DALLAS.lon, 1e9)).toBe(false);
    });

    it("works across the antimeridian (Hawaii/Alaska stores)", () => {
        expect(haversineDistance(0, 179.9995, 0, -179.9995)).toBeLessThan(200);
    });
});
