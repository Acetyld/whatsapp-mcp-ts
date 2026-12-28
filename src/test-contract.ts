// Only for the tests. A verbatim copy of deploy/akkoord/src/contract.ts in the gateway repository (79ca6a4): the
// schema that the akkoord service checks our answers with, and how it signs a proof. Copy it again when that changes.
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";

const tekst = z.string().max(100_000);
const kort = z.string().max(2_000);
const plaatje = z.string().regex(/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/);

/** The blocks a source may put on the card. Unknown fields are refused: nothing may be left out without notice. */
export const Deel = z.discriminatedUnion("soort", [
  z.strictObject({ soort: z.literal("let"), tekst: kort }),
  z.strictObject({ soort: z.literal("velden"), items: z.array(z.tuple([kort, tekst])).max(60) }),
  z.strictObject({ soort: z.literal("tekst"), tekst }),
  z.strictObject({ soort: z.literal("bericht"), naam: kort, nr: kort, tekst, citaat: tekst.optional(), foto: plaatje.optional(), fotoNaam: kort.optional() }),
  z.strictObject({ soort: z.literal("rijen"), items: z.array(z.strictObject({ wat: kort, nr: kort, veld: kort, oud: tekst.optional(), nieuw: tekst })).max(500) }),
  z.strictObject({ soort: z.literal("tabel"), kop: z.array(kort).max(8), rijen: z.array(z.array(kort).max(8)).max(500), totaal: z.array(z.array(kort).max(8)).max(10) }),
  z.strictObject({ soort: z.literal("bestanden"), items: z.array(kort).max(50) }),
  z.strictObject({ soort: z.literal("mail"), html: z.string().max(400_000) }),
  z.strictObject({ soort: z.literal("eerder"), kop: kort, html: z.string().max(400_000) }),
  z.strictObject({ soort: z.literal("links"), items: z.array(kort).max(100) }),
]);
export type Deel = z.infer<typeof Deel>;

export const Voorbeeld = z.object({
  ok: z.literal(true),
  soort: z.enum(["wijzigen", "versturen", "verwijderen", "ingrijpend"]),
  vrij: z.boolean().default(false),
  titel: z.string().min(1).max(120),
  onder: z.string().max(200),
  vraag: z.string().min(1).max(600),
  kort: z.string().min(1).max(90),
  delen: z.array(Deel).min(1).max(40),
  groep: z.object({ sleutel: z.string().max(80), meer: z.string().max(60), bij: z.string().max(80) }).optional(),
  vingerafdruk: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Voorbeeld = z.infer<typeof Voorbeeld>;

export const Uitkomst = z.object({
  status: z.enum(["gedaan", "mislukt", "gewijzigd", "onbekend"]),
  tekst: z.string().max(4_000),
});
export type Uitkomst = z.infer<typeof Uitkomst>;

/** Proof that Dion said yes to exactly this action on exactly this server. See CONTRACT.md. */
export function bewijs(sleutel: string, doel: string, vingerafdruk: string, opdracht: string, nu = Date.now()): string {
  const tot = Math.floor(nu / 1000) + 110;
  const nonce = randomBytes(16).toString("hex");
  const hmac = createHmac("sha256", sleutel).update(`akkoord-v1\n${doel}\n${tot}\n${nonce}\n${vingerafdruk}\n${opdracht}`).digest("hex");
  return `${tot}.${nonce}.${hmac}`;
}
