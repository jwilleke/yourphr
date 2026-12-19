/**
 * How a resource type is asked for, and what to do when the server refuses (yourphr#754).
 *
 * The shape of the problem. Epic and Oracle Health both refuse `Observation?patient=` with a 400
 * whose OperationOutcome says `code: required` — US Core's required combination for Observation is
 * patient + category, and a server is allowed to insist on it. Before yourphr#753 that refusal
 * ended the whole sync; since then it is skipped and named, so an Epic import arrives with no labs
 * and no vital signs. This module is what gets them back.
 *
 * Ask first, fan out on refusal — deliberately, rather than always fanning out:
 *
 *   - A required combination says what a server SHALL support, NOT what it refuses without. Epic
 *     answers a plain `Condition?patient=`, `DiagnosticReport?patient=` and
 *     `DocumentReference?patient=` — all three imported records in the 2026-09-22 live run — even
 *     though US Core lists patient+category for each. Fanning out by default would multiply every
 *     sync's requests for nothing.
 *   - A record that carries NO category matches no category search. Fanning out by default would
 *     silently drop such records on servers that would have returned them to a plain search;
 *     fanning out only where the plain search is refused cannot.
 *
 * So: one search, and if the server answers "required", ask again once per category. What each
 * type's categories are comes from US Core (`us-core-search.ts`), never from a vendor table.
 */
import { FhirHttpError } from './fetch.js';
import { CATEGORY_CODES, INTENT_CODES, categoryIsCombinable, intentIsCombinable } from './us-core-search.js';

/** One search to run: the query parameters, and a label for the job and the log. */
export interface PlannedSearch {
  params: Record<string, string>;
  /** '' for a plain patient search; otherwise the category it covers, or `intent` for the intent search. */
  category: string;
}

/** The first thing to try for a type: the plain patient search every server is expected to answer. */
export function plainSearch(patient: string): PlannedSearch {
  return { params: { patient }, category: '' };
}

/**
 * The fan-out to try after a refusal — one search per category US Core gives this type, or an empty
 * list when there is nothing better to try, which keeps the original refusal as the honest answer.
 */
export function categorySearches(resourceType: string, patient: string): PlannedSearch[] {
  if (!categoryIsCombinable(resourceType)) return [];
  return (CATEGORY_CODES[resourceType] ?? []).map((category) => ({ params: { patient, category }, category }));
}

/**
 * The second attempt for a type that US Core combines with `intent` (MedicationRequest): one search
 * naming every intent, which athenahealth requires — it refuses `MedicationRequest?patient=` with
 * "one of the required parameter combinations [[patient,intent],[_id]] was not provided". Empty for
 * every other type.
 */
export function intentSearches(resourceType: string, patient: string): PlannedSearch[] {
  const intents = INTENT_CODES[resourceType] ?? [];
  if (!intentIsCombinable(resourceType) || intents.length === 0) return [];
  return [{ params: { patient, intent: intents.join(',') }, category: 'intent' }];
}

/**
 * Types a server may refuse to search without a date, and that a date window from the distant past
 * covers whole. Appointment is not in US Core; Oracle Health (Cerner) refuses
 * `Appointment?patient=` with 400 "at least one of date and -date-or-req-period must be provided",
 * and answers `date=ge1900-01-01T00:00:00Z` with every appointment, past and upcoming (it wants a
 * time on the date: "date: must have a time").
 */
export const DATE_WINDOW_TYPES: readonly string[] = ['Appointment'];
export const DATE_WINDOW_START = 'ge1900-01-01T00:00:00Z';

/** The second attempt for a type a server will only search by date: one search from DATE_WINDOW_START on. */
export function dateSearches(resourceType: string, patient: string): PlannedSearch[] {
  return DATE_WINDOW_TYPES.includes(resourceType) ? [{ params: { patient, date: DATE_WINDOW_START }, category: 'date' }] : [];
}

/** Everything worth asking after a refusal: the category fan-out, else the intent search, else a date window, else nothing. */
export function searchesAfterRefusal(resourceType: string, patient: string): PlannedSearch[] {
  const byCategory = categorySearches(resourceType, patient);
  if (byCategory.length > 0) return byCategory;
  const byIntent = intentSearches(resourceType, patient);
  return byIntent.length > 0 ? byIntent : dateSearches(resourceType, patient);
}

/**
 * Is this the refusal that a category fan-out answers?
 *
 * Narrow on purpose. A 400 alone is not enough — a malformed request is also a 400, and retrying it
 * nine times would be nine more malformed requests. The signal is FHIR's own: an OperationOutcome
 * whose issue code is `required`, which is what Epic returns ("this resource requires a category
 * for searching"). Anything else — 403 for a scope never granted, 404, a 5xx — is left alone.
 *
 * One 403 is the same refusal in other words: athenahealth answers 403 `forbidden` whose text says
 * "one of the required parameter combinations … was not provided". That names a missing parameter,
 * not a missing grant, so it is accepted — by that text only; any other 403 is still left alone.
 */
export function refusalWantsMoreParameters(err: unknown): boolean {
  if (!(err instanceof FhirHttpError)) return false;
  const issues = operationOutcomeIssues(err.body);
  // Cerner names the missing parameter under code `invalid`: "at least one of date and
  // -date-or-req-period must be provided". The words, not the code, are what mark it.
  if (err.status === 400) return issues.some((issue) => issue.code === 'required' || /\bmust be provided\b/i.test(issueText(issue)));
  if (err.status === 403) return issues.some((issue) => /required parameter combination/i.test(issueText(issue)));
  return false;
}

type Issue = { code?: string; diagnostics?: string; details?: { text?: string } };

/** What an issue says, from `diagnostics` or, as athenahealth writes it, `details.text`. */
function issueText(issue: Issue): string {
  return issue.diagnostics ?? issue.details?.text ?? '';
}

/** The `issue` array of an OperationOutcome, or [] for a body that is not one. */
function operationOutcomeIssues(body: string): Issue[] {
  try {
    const parsed = JSON.parse(body) as { resourceType?: string; issue?: Issue[] };
    return parsed.resourceType === 'OperationOutcome' ? (parsed.issue ?? []) : [];
  } catch {
    return [];
  }
}

/** The server's own words for why it refused, for the job line. '' when it said nothing usable. */
export function refusalReason(err: unknown): string {
  if (!(err instanceof FhirHttpError)) return '';
  const said = operationOutcomeIssues(err.body).map(issueText).filter((d) => d !== '');
  return said.join('; ').slice(0, 200);
}
