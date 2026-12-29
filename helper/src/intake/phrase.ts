import { createHash } from "node:crypto";

/**
 * The phrase the computer and the portal both show for a computer's public
 * key while it is being connected, so the admin can check that
 * the request they approve came from the computer in front of them: one of
 * 64 words, a dash and four digits, such as TIGER-7841. Both sides must make
 * the same phrase, so a change here is a change on both.
 */

export const PHRASE_WORDS = [
	"TIGER",
	"OTTER",
	"RAVEN",
	"MAPLE",
	"CEDAR",
	"COMET",
	"DELTA",
	"EMBER",
	"FALCON",
	"GARNET",
	"HARBOR",
	"IVORY",
	"JASPER",
	"KESTREL",
	"LANTERN",
	"MEADOW",
	"NECTAR",
	"ORCHID",
	"PEBBLE",
	"QUARTZ",
	"RIVER",
	"SABLE",
	"THISTLE",
	"UMBER",
	"VELVET",
	"WILLOW",
	"YARROW",
	"ZEPHYR",
	"ACORN",
	"BADGER",
	"CANYON",
	"DUNE",
	"EAGLE",
	"FERN",
	"GLACIER",
	"HERON",
	"ISLAND",
	"JUNIPER",
	"KOALA",
	"LAGOON",
	"MARBLE",
	"NUTMEG",
	"OCEAN",
	"PRAIRIE",
	"QUILL",
	"ROBIN",
	"SPRUCE",
	"TUNDRA",
	"UPLAND",
	"VALLEY",
	"WALNUT",
	"BISON",
	"CORAL",
	"DAHLIA",
	"FINCH",
	"GROVE",
	"HAZEL",
	"IRIS",
	"LINDEN",
	"MOSS",
	"NORTH",
	"OLIVE",
	"PLUM",
	"SUMMIT",
] as const;

export function verifyPhrase(publicKey: string): string {
	const h = createHash("sha256").update(publicKey, "utf8").digest();
	const word = PHRASE_WORDS[(h[0] ?? 0) % 64];
	const digits = (((h[1] ?? 0) * 256 + (h[2] ?? 0)) % 10_000)
		.toString()
		.padStart(4, "0");
	return `${word}-${digits}`;
}
