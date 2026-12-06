/**
 * The SDOH grouping data the Clinical & Social History Findings page uses (yourphr#1113).
 * Static and versioned: nothing here is fetched at runtime, and a change to it is a reviewed commit.
 * Every entry names where it came from and when it was read; nothing is inferred beyond it.
 *
 * Retrieved 2026-12-06 from the official LOINC FHIR Terminology Service (HTTP Basic auth):
 *
 *  - LOINC Group LG51306-5 "SDOH", ValueSet expansion, LOINC version 2.83
 *    (expansion timestamp 2026-12-06T10:22:58+00:00; 276 members, one page, server count cap 2000):
 *    https://fhir.loinc.org/ValueSet/$expand?url=http://loinc.org/vs/LG51306-5
 *    Membership is identical to the public page list recorded earlier the same day (0 added, 0 removed).
 *    PRAPARE 93025-5 is not in this group. CodeSystem $lookup of LG51306-5 lists the same 276 LOINC
 *    codes as children and no domain sub-groups.
 *  - Parent group LG41762-2 SocialDeterminantsOfHealth (LOINC 2.83) has six domain sub-groups
 *    (SDH.Community LG41768-9, SDH.Economics LG41763-0, SDH.Education LG41767-1,
 *    SDH.Environment LG41765-5, SDH.Food LG41764-8, SDH.Healthcare LG41766-3). $lookup shows them
 *    as children; each is Inactive and $expand returns 0 members, so LOINC Groups still give
 *    membership of LG51306-5 only, not domains.
 *  - SDOH Clinical Care STU 3 (v3.0.0) SDOH category codes, CodeSystem
 *    http://hl7.org/fhir/us/sdoh-clinicalcare/CodeSystem/SDOHCC-CodeSystemTemporaryCodes:
 *    https://hl7.org/fhir/us/sdoh-clinicalcare/CodeSystem-SDOHCC-CodeSystemTemporaryCodes.html —
 *    the domain codes a source states in Observation/Condition.category.
 *  - US Core 9.0.0 SDOH guidance https://www.hl7.org/fhir/us/core/sdoh.html, the Smoking Status
 *    profile (its Observation.code binding is VSAC 2.16.840.1.113762.1.4.1267.6, which needs a UMLS
 *    login, so only the codes US Core's own examples use are listed) and the Occupation profile
 *    (Observation.code fixed to LOINC 11341-5).
 *
 * This material contains content from LOINC (http://loinc.org). LOINC is copyright Regenstrief
 * Institute, Inc. and the Logical Observation Identifiers Names and Codes (LOINC) Committee and
 * is available at no cost under the license at http://loinc.org/license. LOINC® is a registered
 * United States trademark of Regenstrief Institute, Inc.
 */

export const SDOH_GROUPS_VERSION = '2026-12-06+loinc-2.83';

/** The US Core category code that marks a record as SDOH (CodeSystem us-core-category). */
export const US_CORE_SDOH_CATEGORY = 'sdoh';
/** FHIR observation-category's social history code (US Core Observation Social History / Smoking Status). */
export const SOCIAL_HISTORY_CATEGORY = 'social-history';

export const SDOHCC_CATEGORY_SYSTEM = 'http://hl7.org/fhir/us/sdoh-clinicalcare/CodeSystem/SDOHCC-CodeSystemTemporaryCodes';

/** SDOHCC's SDOH domain codes, in the code system's order, with its displays. */
export const SDOHCC_DOMAINS: readonly { code: string; display: string }[] = [
  { code: 'food-insecurity', display: 'Food Insecurity' },
  { code: 'housing-instability', display: 'Housing Instability' },
  { code: 'homelessness', display: 'Homelessness' },
  { code: 'inadequate-housing', display: 'Inadequate Housing' },
  { code: 'transportation-insecurity', display: 'Transportation Insecurity' },
  { code: 'financial-insecurity', display: 'Financial Insecurity' },
  { code: 'material-hardship', display: 'Material Hardship' },
  { code: 'educational-attainment', display: 'Educational Attainment' },
  { code: 'employment-status', display: 'Employment Status' },
  { code: 'veteran-status', display: 'Veteran Status' },
  { code: 'stress', display: 'Stress' },
  { code: 'social-connection', display: 'Social Connection' },
  { code: 'intimate-partner-violence', display: 'Intimate Partner Violence' },
  { code: 'elder-abuse', display: 'Elder Abuse' },
  { code: 'personal-health-literacy', display: 'Personal Health Literacy' },
  { code: 'health-insurance-coverage-status', display: 'Health Insurance Coverage Status' },
  { code: 'medical-cost-burden', display: 'Medical Cost Burden' },
  { code: 'digital-literacy', display: 'Digital Literacy' },
  { code: 'digital-access', display: 'Digital Access' },
  { code: 'utility-insecurity', display: 'Utility Insecurity' },
  { code: 'language-access', display: 'Language Access' },
  { code: 'incarceration-status', display: 'Incarceration Status' },
];

/** US Core Smoking Status: the profile canonical, and the LOINC codes US Core's own examples use. */
export const SMOKING_STATUS_PROFILE = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-smokingstatus';
export const SMOKING_STATUS_LOINC: readonly string[] = ['72166-2', '105045-9'];

/** US Core Occupation: the profile canonical and its fixed Observation.code. */
export const OCCUPATION_PROFILE = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-occupation';
export const OCCUPATION_LOINC: readonly string[] = ['11341-5'];

export const LOINC_SDOH_GROUP = {
  id: 'LG51306-5',
  url: 'https://loinc.org/LG51306-5',
  expansionUrl: 'https://fhir.loinc.org/ValueSet/$expand?url=http://loinc.org/vs/LG51306-5',
  loincVersion: '2.83',
  retrieved: '2026-12-06',
} as const;

/** LG51306-5 members, official FHIR expansion, LOINC 2.83, in expansion order. */
export const LOINC_SDOH_GROUP_CODES: ReadonlySet<string> = new Set([
    '100202-1', '100212-0', '100353-2', '100823-4', '100825-9', '100934-9', '100935-6', '101337-4', '101691-4', '101789-6',
    '101807-6', '101819-1', '103981-7', '103982-5', '103983-3', '103986-6', '104010-4', '104159-9', '106412-0', '106423-7',
    '107107-5', '107617-3', '107618-1', '107619-9', '107625-6', '11294-6', '28372-1', '45738-2', '46561-7', '52553-5',
    '52556-8', '54899-0', '57712-2', '62929-5', '62933-7', '62944-4', '62945-1', '63015-2', '63017-8', '63018-6',
    '63024-4', '63027-7', '63028-5', '63032-7', '63036-8', '63504-5', '63506-0', '63507-8', '63508-6', '63509-4',
    '63510-2', '63586-2', '63831-2', '63832-0', '63833-8', '63834-6', '63835-3', '63836-1', '63837-9', '63838-7',
    '63839-5', '63840-3', '63841-1', '63842-9', '64035-9', '65464-0', '66357-5', '66362-5', '67040-6', '67050-5',
    '67089-3', '67597-5', '67598-3', '67611-4', '67613-0', '67784-9', '67785-6', '67786-4', '67787-2', '67788-0',
    '67789-8', '67875-5', '68503-2', '68505-7', '68506-5', '68507-3', '68510-7', '68511-5', '71802-3', '74186-8',
    '75274-1', '75706-2', '75802-9', '76437-3', '76499-3', '76506-5', '76511-5', '76513-1', '77234-3', '77244-2',
    '79060-0', '80913-7', '82144-7', '82152-0', '82589-3', '82590-1', '82813-7', '82818-6', '82823-6', '83322-8',
    '83324-4', '83334-3', '83336-8', '83337-6', '83338-4', '85450-5', '85451-3', '85460-4', '85461-2', '85463-8',
    '85465-3', '85466-1', '85467-9', '87300-0', '87303-4', '87535-1', '88121-9', '88122-7', '88123-5', '88124-3',
    '89088-9', '89565-6', '89567-2', '89569-8', '90019-1', '90020-9', '90021-7', '90022-5', '90024-1', '90025-8',
    '90026-6', '91387-1', '91388-9', '91570-2', '91642-9', '91648-6', '91653-6', '91658-5', '91662-7', '91663-5',
    '92257-5', '92274-0', '92278-1', '92279-9', '92657-6', '92661-8', '93026-3', '93028-9', '93029-7', '93030-5',
    '93031-3', '93033-9', '93035-4', '93038-8', '93041-2', '93045-3', '93069-3', '93072-7', '93107-1', '93668-2',
    '93669-0', '93670-8', '93671-6', '93672-4', '93673-2', '93674-0', '93675-7', '93676-5', '93677-3', '93678-1',
    '93680-7', '93682-3', '93683-1', '94049-4', '94050-2', '94066-8', '95246-5', '95247-3', '95248-1', '95249-9',
    '95250-7', '95251-5', '95252-3', '95253-1', '95254-9', '95255-6', '95256-4', '95257-2', '95258-0', '95259-8',
    '95260-6', '95261-4', '95262-2', '95263-0', '95264-8', '95265-5', '95353-9', '95361-2', '95378-6', '95379-4',
    '95387-7', '95391-9', '95395-0', '95399-2', '95400-8', '95403-2', '95606-0', '95614-4', '95615-1', '95616-9',
    '95617-7', '95618-5', '95619-3', '95866-0', '96433-8', '96434-6', '96435-3', '96436-1', '96437-9', '96438-7',
    '96439-5', '96440-3', '96441-1', '96442-9', '96443-7', '96444-5', '96445-2', '96446-0', '96447-8', '96575-6',
    '96576-4', '96577-2', '96578-0', '96579-8', '96580-6', '96581-4', '96582-2', '96583-0', '96584-8', '96585-5',
    '96743-0', '96747-1', '96749-7', '96753-9', '96778-6', '96780-2', '96781-0', '96782-8', '96876-8', '96880-0',
    '96951-9', '97060-8', '98068-0', '98078-9', '98079-7', '98094-6', '98155-5', '98161-3', '98917-8', '98967-3',
    '98975-6', '99549-8', '99550-6', '99553-0', '99554-8', '99555-5',
]);
