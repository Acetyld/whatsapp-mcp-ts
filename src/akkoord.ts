/**
 * The source side of the approval service (`akkoord` on the Bifrost gateway). That service shows the user one
 * card and asks him once; this server says what is on the card (akkoord_voorbeeld) and sends only with proof
 * of his yes (akkoord_uitvoeren). The agreement between the two is CONTRACT.md in the gateway repository.
 * Here: the proof, the fingerprint and the card. The tools themselves are in tools.ts.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { sendAs, type Fetched } from "./uploads.ts";

/** How far ahead a proof may be valid, in seconds. */
const MAX_AHEAD = 120;

const sha256 = (v: string | Buffer): string => createHash("sha256").update(v).digest("hex");

/**
 * Proofs that Dion said yes to exactly this action on exactly this server. Each works once. One process holds
 * the WhatsApp login (lease.ts), so the used ones only have to be remembered here. After a restart they are
 * gone: a proof that can be from before the start is refused.
 */
export class Bewijzen {
  private readonly sleutel: string;
  private readonly doel: string;
  private readonly start: number;
  private readonly used = new Map<string, number>();

  constructor(opts: { sleutel: string; doel: string }, startMs = Date.now()) {
    this.sleutel = opts.sleutel;
    this.doel = opts.doel;
    this.start = startMs / 1000;
  }

  /** Uses the proof, or says why it does not count. No await in here: two calls cannot both use it. */
  gebruik(a: { opdracht: string; vingerafdruk: string; bewijs: string }, nowMs = Date.now()): string | null {
    const m = /^(\d{1,12})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(a.bewijs);
    if (!m) return "het bewijs van goedkeuring is onleesbaar";
    const [, tot, nonce, hmac] = m as unknown as [string, string, string, string];
    const good = createHmac("sha256", this.sleutel)
      .update(`akkoord-v1\n${this.doel}\n${tot}\n${nonce}\n${a.vingerafdruk}\n${a.opdracht}`)
      .digest();
    if (!timingSafeEqual(Buffer.from(hmac, "hex"), good)) return "het bewijs van goedkeuring klopt niet";
    const now = nowMs / 1000;
    if (Number(tot) < now || Number(tot) > now + MAX_AHEAD) return "het bewijs van goedkeuring is verlopen";
    if (Number(tot) < this.start + MAX_AHEAD) return "deze server is net gestart, probeer het over een halve minuut opnieuw";
    for (const [n, until] of this.used) if (until < now) this.used.delete(n);
    if (this.used.has(nonce)) return "het bewijs van goedkeuring is al gebruikt";
    this.used.set(nonce, Number(tot));
    return null;
  }
}

/** Everything that decides what arrives where, as it is right now. */
export type Vertrek = {
  chat: string;
  naam: string;
  nummer: string | null;
  /** The other members of a group, null for a person. */
  leden: { jids: string[]; namen: string[] } | null;
  tekst: string;
  /** The message this replies to: what WhatsApp gets as the quote. */
  antwoord: { id: string; van: string; tekst: string; bericht: Uint8Array } | null;
  bijlage: Fetched | null;
  /** The next messages to this chat that need no new question, until (unix seconds). */
  daarna: { aantal: number; tot: number } | null;
};

/** Over everything that leaves or that the yes allows. Any difference gives another fingerprint. */
export function vingerafdruk(v: Vertrek): string {
  return sha256(
    JSON.stringify({
      soort: "whatsapp-versturen-1",
      chat: v.chat,
      naam: v.naam,
      nummer: v.nummer,
      leden: v.leden && [...v.leden.jids].sort(),
      tekst: v.tekst,
      antwoord: v.antwoord && { id: v.antwoord.id, van: v.antwoord.van, bericht: sha256(Buffer.from(v.antwoord.bericht)) },
      bijlage: v.bijlage && {
        inhoud: sha256(v.bijlage.data),
        naam: v.bijlage.name,
        type: v.bijlage.mime,
        als: sendAs(v.bijlage.soort),
      },
      daarna: v.daarna,
    }),
  );
}

/** One line: a name or file name must not be able to write a line of its own, or turn the text around. */
export function eenRegel(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/ {2,}/g, " ").trim();
}

/** At most n characters, never half an emoji. */
export function kort(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).replace(/[\ud800-\udbff]$/, "")}…`;
}

function grootte(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} kB` : `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}

function moment(ts: number): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("nl-NL", { timeZone: "Europe/Amsterdam", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ts * 1000))
      .map((x) => [x.type, x.value]),
  );
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
}

const SOORT = { image: "foto", video: "video", audio: "geluidsbestand", document: "bestand" } as const;
const MAX_VRAAG = 600;
const MAX_KORT = 90;
const MAX_CITAAT = 500;
const MAX_LEDEN = 40;

type Deel =
  | { soort: "let"; tekst: string }
  | { soort: "velden"; items: [string, string][] }
  | { soort: "bericht"; naam: string; nr: string; tekst: string; citaat?: string; foto?: string; fotoNaam?: string }
  | { soort: "bestanden"; items: string[] };

/** The answer of akkoord_voorbeeld. foto: the small version, null when it cannot be shown or there is none. */
export function kaart(v: Vertrek, eigenNummer: string | null, foto: string | null) {
  const naam = kort(eenRegel(v.naam), 60);
  // A name is chosen by someone else, so the real address is always next to it.
  const adres = v.nummer ?? v.chat;
  const anderen = v.leden?.jids.length ?? 0;
  const bij = v.bijlage;
  const als = bij ? SOORT[sendAs(bij.soort)] : null;
  const bestand = bij ? `${kort(eenRegel(bij.name), 120)}, ${grootte(bij.data.length)}` : null;
  const daarna = v.daarna
    ? `Daarna ${v.daarna.aantal === 1 ? "mag nog 1 bericht" : `mogen nog ${v.daarna.aantal} berichten`} naar deze chat zonder nieuwe vraag, tot ${moment(v.daarna.tot)}.`
    : null;

  const wie = v.leden
    ? `Appje sturen in de groep ${naam} (${anderen} ${anderen === 1 ? "ander lid" : "andere leden"}, ${adres})?`
    : `Appje sturen aan ${naam} (${adres})?`;
  const rest = [
    bij ? `Met 1 ${als}: ${kort(eenRegel(bij.name), 60)}, ${grootte(bij.data.length)}.` : null,
    v.antwoord ? `Als antwoord op een bericht van ${kort(eenRegel(v.antwoord.van), 40)}.` : null,
    daarna,
  ].filter((r) => r !== null);
  const tekst = eenRegel(v.tekst);
  const ruimte = MAX_VRAAG - [wie, ...rest].join("\n").length - 60;
  const begin = kort(tekst, Math.min(200, ruimte));
  const regel = tekst ? [begin === tekst ? `Tekst: ${tekst}` : `Tekst (het begin, ${v.tekst.length} tekens in totaal): ${begin}`] : [];

  const staart = ` (${adres})${als ? `, met ${als}` : ""}${v.daarna ? `, +${v.daarna.aantal} zonder vraag` : ""}`;
  const kop = v.leden ? "Groep " : "Appje aan ";

  const delen: Deel[] = [];
  if (daarna) delen.push({ soort: "let", tekst: daarna });
  if (v.leden) {
    const namen = v.leden.namen.slice(0, MAX_LEDEN).map((n) => kort(eenRegel(n), 80));
    const over = v.leden.namen.length - namen.length;
    delen.push({ soort: "velden", items: [[`Andere leden (${anderen})`, `${namen.join("\n")}${over ? `\nen nog ${over} ${over === 1 ? "ander" : "anderen"}, hier niet getoond` : ""}`]] });
  }
  if (als === "foto" && !foto) delen.push({ soort: "let", tekst: "De foto kan hier niet worden getoond. Bekijk het bestand zelf voordat je ja zegt." });
  const citaat = v.antwoord?.tekst ?? "";
  const extra = citaat.length - MAX_CITAAT;
  delen.push({
    soort: "bericht",
    naam,
    nr: adres,
    tekst: v.tekst,
    ...(v.antwoord ? { citaat: `${kort(eenRegel(v.antwoord.van), 60)}: ${extra > 0 ? `${citaat.slice(0, MAX_CITAAT).replace(/[\ud800-\udbff]$/, "")}… (nog ${extra} tekens, hier niet getoond)` : citaat}` } : {}),
    ...(als === "foto" ? { fotoNaam: bestand!, ...(foto ? { foto } : {}) } : {}),
  });
  if (bij && als !== "foto") delen.push({ soort: "bestanden", items: [`${bestand} (${als})`] });

  return {
    ok: true as const,
    soort: "versturen" as const,
    vrij: false,
    titel: v.antwoord ? "WhatsApp-antwoord versturen" : "WhatsApp versturen",
    onder: eigenNummer ? `Vanaf je eigen nummer ${eigenNummer}` : "Vanaf je eigen nummer",
    vraag: [wie, ...regel, ...rest].join("\n"),
    kort: `${kop}${kort(naam, MAX_KORT - kop.length - staart.length)}${staart}`,
    delen,
    vingerafdruk: vingerafdruk(v),
  };
}

export type Uitkomst = { status: "gedaan" | "mislukt" | "gewijzigd" | "onbekend"; tekst: string };

/** One action as akkoord hands it over: {"actie": "versturen", "gegevens": {...}}. Unknown fields are refused. */
export function leesOpdracht<T extends z.ZodRawShape>(opdracht: string, velden: T): z.infer<z.ZodObject<T>> {
  let json: unknown;
  try {
    json = JSON.parse(opdracht);
  } catch {
    throw new Error("de opdracht is geen geldige JSON");
  }
  const p = z.strictObject({ actie: z.literal("versturen"), gegevens: z.strictObject(velden) }).safeParse(json);
  if (!p.success) {
    const i = p.error.issues[0]!;
    if (i.path[0] === "actie") throw new Error("deze server kent alleen de actie versturen");
    throw new Error(`de gegevens kloppen niet (${i.path.slice(1).join(".") || "gegevens"}: ${i.message}). Gebruik precies de argumenten van versturen.`);
  }
  return p.data.gegevens as z.infer<z.ZodObject<T>>;
}

export class TeLaat extends Error {}

/** Stops waiting after ms. What was started may still go on. */
export async function binnen<T>(work: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_ok, no) => {
        t = setTimeout(() => no(new TeLaat("het duurde te lang")), ms);
      }),
    ]);
  } finally {
    clearTimeout(t);
  }
}
