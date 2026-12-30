import { createHash } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { machineNameSchema } from '../src/shared';

const wordCount = 1626;
const wordListHash = '4aadd39271a0e7eba64292fff0e7a19b553b6a987616ccd0e3929dd6c0e8be9f';
const fewestLocations = 110_000;
const headerLine = /^\s*wordlist ver .*$/gim;
// The file ends with seven words of three letters that only mark the end of an encoded text. The rest have four to
// seven letters.
const shortestWord = 4;
const removedMark = 'X';

/** The 100 cities that are offered first, from section 5 of the spec, with the name to use where it differs. */
const commonCities = `
AE DXB; AT VIE=Vienna; AU MEL; AU SYD; BG SOF; BR SAO; CA BHA; CA MTR; CA TOR; CA VAN; CH ZRH; CL SCL; CZ PRG=Prague;
DE BER; DE DUS; DE FKS; DE FRA=Frankfurt; DE MUC=Munich; DE NUE=Nuremberg; DK CPH=Copenhagen; ES MAD; FI HEL=Helsinki;
FR GRV; FR MRS; FR PAR; FR ROU; FR SXB; GB CVT; GB LON; GB MNC; HK HKG; IE DUB; IL TLV=Tel Aviv; IN BLR; IN BOM=Mumbai;
IN MAA=Chennai; IT MIL=Milan; JP OSA; JP TYO; KR SEL; LT VNO; LU BSN; LU LUX; LV RIX; MD KIV=Chisinau; NL AMS; NL DRO;
NL NAW; NL RTM; NO OSL; NO TRF; NZ AKL; PL WAW=Warsaw; PT LIS=Lisbon; RO BUH=Bucharest; SE STO; SG SIN; TR IST; TW TPE;
US ATL; US BOS; US BUF; US CHI; US CLE; US CLT; US CMH; US DAL; US DEN; US DET; US EWR; US FNC; US FYA; US HIO; US HNL;
US HOU; US JAX; US LAS; US LAX; US MES; US MIA; US MKC; US NYC; US PDX; US PHL; US PHX; US PIL; US PIT; US QAS; US SCZ;
US SEA; US SFO; US SJC; US SLC; US STL; US TPA; US UYK; US WAS; VN HAN; VN SGN; ZA JNB`;

/** One word on each line, sorted. Throws unless it is exactly the known list. */
export function cleanWordList(source: string): string {
  const words = source
    .replaceAll(headerLine, '')
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length >= shortestWord && machineNameSchema.safeParse(word).success);
  const unique = [...new Set(words)].sort();
  const cleaned = `${unique.join('\n')}\n`;
  const hash = createHash('sha256').update(cleaned).digest('hex');
  if (unique.length !== wordCount || hash !== wordListHash) {
    throw new Error(`This is not the known word list: ${unique.length} words with the hash ${hash}. Ask the owner`);
  }
  return cleaned;
}

interface SourceRow {
  Change: string;
  Country: string;
  Location: string;
  NameWoDiacritics: string;
  Subdivision: string;
}

/** Lines of UN/LOCODE, city, region and `common` or nothing, with tabs between them. */
export function cleanLocations(source: string): string {
  const places = new Map<string, { city: string; region: string }>();
  for (const row of parse<SourceRow>(source, { columns: true, bom: true })) {
    const unlocode = `${row.Country} ${row.Location}`;
    if (row.Location !== '' && row.Change !== removedMark && !places.has(unlocode)) {
      places.set(unlocode, { city: row.NameWoDiacritics.trim(), region: row.Subdivision.trim() });
    }
  }
  if (places.size < fewestLocations) {
    throw new Error(`Only ${places.size} locations, and there should be at least ${fewestLocations}`);
  }
  const common = new Map(
    commonCities.split(';').map((entry) => {
      const [unlocode = '', name] = entry.trim().split('=');
      return [unlocode, name] as const;
    }),
  );
  for (const unlocode of common.keys()) {
    if (!places.has(unlocode)) throw new Error(`${unlocode} is missing from the locations`);
  }
  const lines = [...places].map(([unlocode, { city, region }]) => {
    const fields = [unlocode, common.get(unlocode) ?? city, region, common.has(unlocode) ? 'common' : ''];
    if (!/^[A-Z]{2} [A-Z0-9]{3}$/.test(unlocode) || city === '' || /[\t\n]/.test(fields.join(''))) {
      throw new Error(`The location ${unlocode} cannot be read`);
    }
    return fields.join('\t');
  });
  return `${lines.join('\n')}\n`;
}
