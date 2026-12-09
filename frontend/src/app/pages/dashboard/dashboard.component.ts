import {Component, OnDestroy, OnInit, ChangeDetectionStrategy} from '@angular/core';
import {Router} from '@angular/router';
import {CdkDragDrop, moveItemInArray} from '@angular/cdk/drag-drop';
import {Subject, Subscription, of} from 'rxjs';
import {debounceTime, distinctUntilChanged, switchMap, catchError} from 'rxjs/operators';
import {FastenApiService} from '../../services/fasten-api.service';
import {AuthService} from '../../services/auth.service';
import {DashboardPreferencesService} from '../../services/dashboard-preferences.service';
import {Summary} from '../../models/fasten/summary';
import {ClassifiedCondition} from '../../models/fasten/classified-condition';
import {ClassifiedAllergy} from '../../models/fasten/classified-allergy';
import {ResourceListItem} from '../../models/fasten/resource-list-item';
import {displayFhirDate} from '../../../lib/utils/implant-date';
import {groupSummaries} from '../health/health-metrics';

// The palette a patient can pick a tile color from (matches the SCSS .tile-color-* classes).
export const TILE_PALETTE = ['amber', 'blue', 'red', 'green', 'teal', 'purple', 'pink', 'gray']

// A large-icon category tile. Labels pair plain language (label) with the
// standardized clinical term (clinicalLabel) so the record stays legible to
// the patient and useful to providers (#262). color is the default palette
// hue (patient-overridable); unit is the noun in the count sub-line.
export interface DashboardTile {
  id: string
  label: string
  clinicalLabel: string
  icon: string
  route: string
  resourceTypes: string[]
  count: number
  color: string
  unit: string
  // countKey tiles get their count from a classifier (not the summary resource counts): concerns
  // from the condition classifier, social history from the SDOH findings (#1113), allergies from the
  // allergy classifier (so "no known allergy" negations are excluded — #290).
  countKey?: 'concerns' | 'social-history' | 'allergies' | 'health'
}

export const DEFAULT_TILES: DashboardTile[] = [
  {id: 'concerns', label: 'Medical Concerns', clinicalLabel: 'Active health problems', icon: 'fa-solid fa-heart-pulse', route: '/medical-concerns', resourceTypes: [], count: 0, color: 'red', unit: 'active', countKey: 'concerns'},
  {id: 'patient-profile', label: 'Patient Profile', clinicalLabel: 'Demographics & care provider', icon: 'fa-solid fa-id-card', route: '/patient-profile', resourceTypes: ['Patient'], count: 0, color: 'gray', unit: 'records'},
  // US Core SDOH (https://www.hl7.org/fhir/us/core/sdoh.html) — the findings a provider recorded (#1113).
  {id: 'social-history', label: 'Clinical & Social History Findings', clinicalLabel: 'Social history & SDOH', icon: 'fa-solid fa-people-roof', route: '/social-history', resourceTypes: [], count: 0, color: 'purple', unit: 'findings', countKey: 'social-history'},
  {id: 'medications', label: 'Medications', clinicalLabel: 'Prescriptions & medication statements', icon: 'fa-solid fa-pills', route: '/medications', resourceTypes: ['MedicationRequest', 'MedicationStatement', 'Medication', 'MedicationAdministration', 'MedicationDispense'], count: 0, color: 'amber', unit: 'records'},
  {id: 'allergies', label: 'Allergies', clinicalLabel: 'Allergies & intolerances', icon: 'fa-solid fa-triangle-exclamation', route: '/allergies', resourceTypes: ['AllergyIntolerance'], count: 0, color: 'pink', unit: 'recorded', countKey: 'allergies'},
  {id: 'lab-results', label: 'Lab Results', clinicalLabel: 'Observations & diagnostic reports', icon: 'fa-solid fa-flask', route: '/labs', resourceTypes: ['Observation', 'DiagnosticReport'], count: 0, color: 'blue', unit: 'results'},
  {id: 'health', label: 'Health', clinicalLabel: 'Wearables & device readings', icon: 'fa-solid fa-chart-line', route: '/health', resourceTypes: [], count: 0, color: 'red', unit: 'metrics', countKey: 'health'},
  {id: 'immunizations', label: 'Immunizations', clinicalLabel: 'Vaccinations', icon: 'fa-solid fa-syringe', route: '/immunizations', resourceTypes: ['Immunization'], count: 0, color: 'green', unit: 'on file'},
  {id: 'visits', label: 'Visits & Notes', clinicalLabel: 'Encounters', icon: 'fa-solid fa-notes-medical', route: '/medical-history', resourceTypes: ['Encounter'], count: 0, color: 'teal', unit: 'encounters'},
  {id: 'procedures', label: 'Procedures', clinicalLabel: 'Procedures & surgeries', icon: 'fa-solid fa-user-nurse', route: '/procedures', resourceTypes: ['Procedure'], count: 0, color: 'purple', unit: 'procedures'},
  // Counts documents, not the files stored behind them (#776). A DocumentReference IS the document; its
  // Binary is the file body the sync now fetches and stores, so counting both showed every fetched
  // document twice. Binary stays out of every tile's resourceTypes.
  {id: 'documents', label: 'Documents', clinicalLabel: 'Clinical documents & files', icon: 'fa-solid fa-file-medical', route: '/medical-history', resourceTypes: ['DocumentReference', 'Media'], count: 0, color: 'gray', unit: 'documents'},
  // Counts ONLY Practitioner, because /practitioners lists only practitioners (#525). It previously
  // summed Practitioner + Organization + CareTeam, so the tile promised a number the page could not
  // show — 4 on the seed data, 2 rows on arrival — and called the total "practitioners" when most of
  // it was organizations. A count is a claim about what you will find; it has to match the
  // destination. Organizations and care teams have no page of their own yet (#535).
  {id: 'care-team', label: 'Practitioners', clinicalLabel: 'Practitioners involved in your care', icon: 'fa-solid fa-user-doctor', route: '/practitioners', resourceTypes: ['Practitioner'], count: 0, color: 'teal', unit: 'practitioners'},
]

@Component({
    selector: 'app-dashboard',
    templateUrl: './dashboard.component.html',
    styleUrls: ['./dashboard.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class DashboardComponent implements OnInit, OnDestroy {
  displayDate = displayFhirDate;
  loading = false

  lastUpdated: Date = null
  sourceCount = 0

  greeting = 'Welcome'
  patientName = ''       // full name of the record being viewed
  patientFirstName = ''

  recentActivity: ResourceListItem[] = []

  searchQuery = ''
  searchResults: ResourceListItem[] = []
  searching = false

  tiles: DashboardTile[] = []
  /** False once the server says health is off (404 from /secure/health/metrics). */
  healthAvailable = true
  customizing = false
  hasCustomOrder = false
  hasCustomColors = false
  palette = TILE_PALETTE

  private userId: string = undefined
  private searchInput$ = new Subject<string>()
  private searchSub: Subscription

  constructor(
    private fastenApi: FastenApiService,
    private authService: AuthService,
    private dashboardPreferences: DashboardPreferencesService,
    private router: Router,
  ) { }

  ngOnInit() {
    this.loading = true
    this.greeting = this.timeOfDayGreeting()
    this.loadPatientName()
    this.loadRecentActivity()
    this.wireSearch()

    // paint immediately with the default order; re-apply the saved order once
    // the user id arrives (preferences are scoped per user)
    this.tiles = DEFAULT_TILES.map((tile) => ({...tile}))

    this.authService.GetCurrentUser().then((claims) => {
      this.userId = claims?.sub
    }).catch(() => {
      this.userId = undefined
    }).finally(() => {
      this.tiles = this.applySavedOrder(this.tiles)
      this.applySavedColors(this.tiles)
      this.hasCustomOrder = this.dashboardPreferences.hasCustomTileOrder(this.userId)
      this.hasCustomColors = this.dashboardPreferences.hasCustomTileColors(this.userId)
    })

    this.fastenApi.getSummary().subscribe({
      next: (summary: Summary) => {
        this.loading = false
        this.populateTileCounts(summary)

        this.sourceCount = summary.sources?.length || 0
        if (summary.sources && summary.sources.length > 0) {
          this.lastUpdated = summary.sources.reduce((latest, source) => {
            const sourceDate = new Date(source.updated_at);
            return sourceDate > latest ? sourceDate : latest;
          }, new Date(0));
        }
      },
      error: () => { this.loading = false }
    })

    // The backend classifier synthesizes Condition.category + display state and separates real
    // health problems from social/administrative "Personal Health Conditions". The Medical Concerns
    // tile is counted from it (not the raw Condition count).
    this.fastenApi.getReconciledConditions().subscribe({
      next: (rows: ClassifiedCondition[]) => {
        const problems = (rows || []).filter((r) => r.category === 'problem-list-item')
        // Concerns = Active + Remission (still tracked) + Unknown (shown, never assumed); RuledOut is
        // excluded, Resolved is past, and entered-in-error never reaches the client.
        const concerns = problems.filter((r) => r.state === 'Active' || r.state === 'Remission' || r.state === 'Unknown')
        this.setTileCount('concerns', concerns.length)
      },
    })

    // Clinical & Social History Findings (#1113): every finding the page lists.
    this.fastenApi.getSdohFindings().subscribe({
      next: (rows) => this.setTileCount('social-history', (rows || []).length),
      error: () => { /* the tile keeps 0 */ },
    })

    // The Allergies tile counts REAL allergies only — the allergy classifier flags "no known allergy"
    // negation assertions (noKnown), which must not inflate the count (#290). RuledOut (refuted) is
    // also excluded; everything else the record states is counted.
    this.fastenApi.getClassifiedAllergies().subscribe({
      next: (rows: ClassifiedAllergy[]) => {
        const real = (rows || []).filter((r) => !r.noKnown && r.state !== 'RuledOut')
        this.setTileCount('allergies', real.length)
      },
    })

    // yourphr#314: health is off by default (yourphr.health.enabled), and then its routes answer 404.
    // An instance without health shows no Health tile rather than one that opens an empty page.
    this.fastenApi.getHealthMetrics().subscribe({
      next: (catalog) => {
        this.setTileCount('health', groupSummaries(catalog.metrics || []).length)
      },
      error: (err: {status?: number}) => {
        if (err?.status === 404) this.hideHealthTile()
      },
    })
  }

  ngOnDestroy() {
    this.searchSub?.unsubscribe()
  }

  private timeOfDayGreeting(): string {
    const hour = new Date().getHours()
    if (hour < 12) return 'Good morning'
    if (hour < 18) return 'Good afternoon'
    return 'Good evening'
  }

  // Whose record this is (#888): only a Patient the person confirmed as themselves (#761). A family
  // PHR holds several; with none confirmed the greeting names no one rather than guess.
  private loadPatientName() {
    this.fastenApi.getSelfPatient().subscribe({
      next: ({patient}) => {
        const raw = patient?.resource_raw as any
        const name = raw?.name?.find((n) => n?.use === 'official') || raw?.name?.[0]
        if (!name) return
        const given = (name.given || []).join(' ')
        this.patientFirstName = (name.given && name.given[0]) || ''
        this.patientName = (name.text || `${given} ${name.family || ''}`).trim()
      },
      error: () => { /* greeting falls back to a generic welcome */ },
    })
  }

  private loadRecentActivity() {
    this.fastenApi.getRecentResources(5).subscribe({
      next: (items) => { this.recentActivity = items || [] },
      error: () => { this.recentActivity = [] },
    })
  }

  private wireSearch() {
    this.searchSub = this.searchInput$.pipe(
      debounceTime(250),
      distinctUntilChanged(),
      switchMap((q) => {
        const query = (q || '').trim()
        if (query.length < 2) { this.searching = false; return of([] as ResourceListItem[]) }
        this.searching = true
        return this.fastenApi.searchResources(query).pipe(catchError(() => of([] as ResourceListItem[])))
      }),
    ).subscribe((results) => {
      this.searching = false
      this.searchResults = results
    })
  }

  onSearchInput(value: string) {
    this.searchQuery = value
    this.searchInput$.next(value)
  }

  clearSearch() {
    this.searchQuery = ''
    this.searchResults = []
    this.searching = false
  }

  openResource(item: ResourceListItem) {
    this.router.navigate(['/explore', item.source_id, 'resource', item.source_resource_id])
  }

  // map a FHIR resource type to a Font Awesome icon for the recent/search lists
  iconForType(resourceType: string): string {
    const map: Record<string, string> = {
      Condition: 'fa-heart-pulse',
      MedicationRequest: 'fa-pills', MedicationStatement: 'fa-pills', MedicationDispense: 'fa-pills', Medication: 'fa-pills', MedicationAdministration: 'fa-pills',
      AllergyIntolerance: 'fa-triangle-exclamation',
      Observation: 'fa-flask', DiagnosticReport: 'fa-flask',
      Immunization: 'fa-syringe',
      Encounter: 'fa-notes-medical',
      Procedure: 'fa-user-nurse',
      DocumentReference: 'fa-file-medical', Media: 'fa-file-medical', Binary: 'fa-file-medical',
      Practitioner: 'fa-user-doctor', Organization: 'fa-hospital', CareTeam: 'fa-user-doctor',
    }
    return 'fa-solid ' + (map[resourceType] || 'fa-file-lines')
  }

  /** Health is not on for this instance: drop its tile, and keep it dropped across a reset. */
  private hideHealthTile() {
    this.healthAvailable = false
    this.tiles = this.tiles.filter((tile) => tile.id !== 'health')
  }

  private setTileCount(countKey: NonNullable<DashboardTile['countKey']>, count: number) {
    const tile = this.tiles.find((t) => t.countKey === countKey)
    if (tile) tile.count = count
  }

  private populateTileCounts(summary: Summary) {
    const countsByType: Record<string, number> = {}
    for (const typeCount of (summary.resource_type_counts || [])) {
      countsByType[typeCount.resource_type] = typeCount.count
    }
    for (const tile of this.tiles) {
      if (tile.countKey) continue // counted from the classifier, not summary resource counts
      tile.count = tile.resourceTypes.reduce((sum, resourceType) => sum + (countsByType[resourceType] || 0), 0)
    }
  }

  private applySavedOrder(tiles: DashboardTile[]): DashboardTile[] {
    const savedOrder = this.dashboardPreferences.getTileOrder(this.userId)
    if (!savedOrder?.length) return tiles
    // saved ids first (in saved order), then any tiles added since the save
    const byId = new Map(tiles.map((tile) => [tile.id, tile]))
    const ordered = savedOrder.map((id) => byId.get(id)).filter((tile) => !!tile)
    const remaining = tiles.filter((tile) => !savedOrder.includes(tile.id))
    return [...ordered, ...remaining]
  }

  private applySavedColors(tiles: DashboardTile[]): void {
    const savedColors = this.dashboardPreferences.getTileColors(this.userId)
    for (const tile of tiles) {
      const color = savedColors[tile.id]
      if (color && this.palette.includes(color)) tile.color = color
    }
  }

  setTileColor(tile: DashboardTile, color: string) {
    tile.color = color
    this.dashboardPreferences.setTileColor(tile.id, color, this.userId)
    this.hasCustomColors = true
  }

  openTile(tile: DashboardTile) {
    if (this.customizing) return
    this.router.navigate([tile.route])
  }

  toggleCustomizing() {
    this.customizing = !this.customizing
  }

  onTileDrop(event: CdkDragDrop<DashboardTile[]>) {
    moveItemInArray(this.tiles, event.previousIndex, event.currentIndex)
    this.dashboardPreferences.setTileOrder(this.tiles.map((tile) => tile.id), this.userId)
    this.hasCustomOrder = true
  }

  resetTileOrder() {
    this.dashboardPreferences.resetTileOrder(this.userId)
    this.dashboardPreferences.resetTileColors(this.userId)
    this.hasCustomOrder = false
    this.hasCustomColors = false
    const countsById = new Map(this.tiles.map((tile) => [tile.id, tile.count]))
    this.tiles = DEFAULT_TILES
      .filter((tile) => this.healthAvailable || tile.id !== 'health')
      .map((tile) => ({...tile, count: countsById.get(tile.id) ?? 0}))
  }
}
