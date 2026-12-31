import { Component, OnInit, ChangeDetectionStrategy, DestroyRef, inject } from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {FastenApiService} from '../../services/fasten-api.service';
import {ActivatedRoute, Router} from '@angular/router';
import {ResourceFhir} from '../../models/fasten/resource_fhir';
import {fhirModelFactory} from '../../../lib/models/factory';
import {ResourceType} from '../../../lib/models/constants';
import {FastenDisplayModel} from '../../../lib/models/fasten/fasten-display-model';
import {Clipboard} from '@angular/cdk/clipboard';
import {forkJoin, of} from 'rxjs';
import {catchError, switchMap} from 'rxjs/operators';
import {relatedRecordGroups, RelatedRecordsGroup} from './related_records';

/**
 * Last breadcrumb label from fields present on the resource only (#448).
 * Prefer codeable display + code when both exist, e.g. "Death Certification (308646001)".
 * Never invent text.
 */
export function resourceDetailCrumbTitle(resource: ResourceFhir, displayModel: FastenDisplayModel | null): string {
  const raw = (resource?.resource_raw || {}) as Record<string, any>

  const fromCodeable = (cc: any): string | undefined => {
    if (!cc) { return undefined }
    const display = cc.text || cc.coding?.[0]?.display
    const code = cc.coding?.[0]?.code
    if (display && code) { return `${display} (${code})` }
    if (display) { return display }
    if (code) { return code }
    return undefined
  }

  // Encounter / many clinical types: type[0]
  const typeField = raw['type']
  const fromType = fromCodeable(
    Array.isArray(typeField) ? typeField[0] : typeField
  )
  if (fromType) { return fromType }

  // Observation, DiagnosticReport, Condition, etc.: code
  const fromCode = fromCodeable(raw['code'])
  if (fromCode) { return fromCode }

  // Media
  const content = raw['content']
  if (content?.title) { return String(content.title) }

  // Consent
  const sourceAttachment = raw['sourceAttachment']
  if (sourceAttachment?.title) { return String(sourceAttachment.title) }

  // API-provided sort title
  if (resource?.sort_title) { return String(resource.sort_title) }

  // Display-model title fields when factory succeeded
  const dm = displayModel as any
  if (dm?.display) { return String(dm.display) }
  if (dm?.title) { return String(dm.title) }

  // Last resort: ids already on the resource (not invented labels)
  return resource?.source_resource_id || raw['id'] || 'detail'
}

@Component({
    selector: 'app-resource-detail',
    templateUrl: './resource-detail.component.html',
    styleUrls: ['./resource-detail.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class ResourceDetailComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef)
  loading = false
  loadError = ''

  sourceId = ""
  /** First crumb: connected source display, else Patient subject.display, else short source id. */
  sourceOrPatientLabel = ""
  resourceType = ""
  resourceTitle = ""
  resource: ResourceFhir = null
  displayModel: FastenDisplayModel = null

  constructor(private fastenApi: FastenApiService, private router: Router, private route: ActivatedRoute, private clipboard: Clipboard) {
  }

  relatedGroups: RelatedRecordsGroup[] = []
  relatedError = ""
  private routeGeneration = 0

  loadRelated(): void {
    const r = this.resource
    const generation = this.routeGeneration
    this.relatedGroups = []
    this.relatedError = ""
    // Nearly every record points at the patient; never expand a patient or a file.
    if (!r || !r.source_resource_type || !r.source_resource_id || r.source_resource_type === 'Patient' || r.source_resource_type === 'Binary') return
    this.fastenApi.getResourceGraph('MedicalHistory', [{
      source_id: r.source_id,
      source_resource_type: r.source_resource_type,
      source_resource_id: r.source_resource_id,
    }]).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: graph => {
        if (generation !== this.routeGeneration || !this.resource) return
        const roots = graph?.results?.[r.source_resource_type] || []
        const root = roots.find(item => item.source_resource_id === r.source_resource_id)
        this.relatedGroups = relatedRecordGroups(this.resource, root?.related_resources || [])
      },
      error: () => {
        if (generation !== this.routeGeneration) return
        this.relatedError = 'Could not load related records. Try again, or return to Explore.'
      },
    })
  }

  private manualSourceId = ""
  deleting = false
  deleteError = ""

  get canDelete(): boolean {
    const r = this.resource
    if (!r || !this.manualSourceId || r.source_id !== this.manualSourceId) return false
    const raw = r.resource_raw as any
    const id = r.source_resource_id || ""
    const type = r.source_resource_type
    if (!id || !type || id.includes("#") || type === "Patient" || type === "DocumentReference" || type === "Binary") return false
    return raw?.meta?.source === "yourphr://patient-ui"
  }

  editing = false
  editSaving = false
  editName = ""
  editStatus = ""
  editDate = ""
  editError = ""
  editSavedMessage = ""
  editReview: string[] = []

  // The edit API rebuilds the record, so offer this form only when every stored field is one it rebuilds.
  get canEdit(): boolean {
    if (!this.canDelete) return false
    const type = this.resource.source_resource_type
    const raw = this.resource.resource_raw as any
    const allowed: Record<string, string[]> = {
      AllergyIntolerance: ["resourceType", "id", "code", "patient", "asserter", "recordedDate", "meta", "note"],
      MedicationStatement: ["resourceType", "id", "status", "medicationCodeableConcept", "subject", "informationSource", "dateAsserted", "meta", "note"],
    }
    if (!allowed[type] || raw?.resourceType !== type) return false
    if (Object.keys(raw).some(key => !allowed[type].includes(key))) return false
    const concept = type === "AllergyIntolerance" ? raw.code : raw.medicationCodeableConcept
    if (!concept || typeof concept.text !== "string" || Object.keys(concept).some(key => key !== "text")) return false
    if (type === "MedicationStatement" && !["active", "stopped", "unknown"].includes(raw.status)) return false
    const date = this.editOriginalDate
    return !date || /^\d{4}-\d{2}-\d{2}$/.test(date) || /^\d{4}-\d{2}-\d{2}T/.test(date)
  }

  get editOriginalDate(): string {
    const raw = this.resource?.resource_raw as any
    if (!raw) return ""
    return (raw.resourceType === "AllergyIntolerance" ? raw.recordedDate : raw.dateAsserted) || ""
  }

  private resetEdit(): void {
    this.editing = false
    this.editSaving = false
    this.editName = ""
    this.editStatus = ""
    this.editDate = ""
    this.editError = ""
    this.editSavedMessage = ""
    this.editReview = []
  }

  startEdit(): void {
    if (!this.canEdit || this.deleting || this.editSaving) return
    this.resetEdit()
    const raw = this.resource.resource_raw as any
    this.editName = raw.resourceType === "AllergyIntolerance" ? raw.code.text : raw.medicationCodeableConcept.text
    this.editStatus = raw.resourceType === "MedicationStatement" && raw.status !== "unknown" ? raw.status : ""
    this.editDate = this.editOriginalDate.slice(0, 10)
    this.editing = true
  }

  cancelEdit(): void {
    if (!this.editSaving) this.resetEdit()
  }

  saveEdit(event?: Event): void {
    event?.preventDefault()
    if (!this.canEdit || !this.editing || this.editSaving || this.deleting) return
    const r = this.resource
    const type = r.source_resource_type
    const name = this.editName.trim()
    this.editError = ""
    if (!name) {
      this.editError = type === "AllergyIntolerance" ? "Enter what you are allergic to." : "Enter the medication."
      return
    }
    const payload: {kind: string, name: string, status?: string, effective_date_time?: string} = {
      kind: type === "AllergyIntolerance" ? "allergy" : "medication",
      name,
    }
    if (type === "MedicationStatement" && this.editStatus) payload.status = this.editStatus
    const originalDay = this.editOriginalDate.slice(0, 10)
    if (this.editDate !== originalDay) {
      if (!this.editDate) {
        this.editError = "Enter the date this record refers to."
        return
      }
      payload.effective_date_time = this.editDate
    }
    this.editSaving = true
    this.fastenApi.editPatientEntry(type, r.source_resource_id, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: data => {
          if (this.resource !== r) return
          const updated = Object.assign(new ResourceFhir(), r, {
            resource_raw: data.resource,
            sort_title: data.sort_title,
          }) as ResourceFhir
          this.resetEdit()
          this.resource = updated
          try {
            this.displayModel = fhirModelFactory(type as ResourceType, updated)
          } catch (e) {
            console.error(e)
            this.displayModel = null
          }
          this.resourceTitle = resourceDetailCrumbTitle(updated, this.displayModel)
          this.editReview = data.needs_review ?? []
          this.editSavedMessage = this.editReview.length
            ? "Correction saved. Confirm the corrected record on the review page to include it in your records."
            : "Correction saved."
        },
        error: () => {
          if (this.resource !== r) return
          this.editSaving = false
          this.editError = "Could not save the correction. Try again, or check your records in Explore."
        },
      })
  }

  askDelete(dialog: HTMLDialogElement): void {
    if (!this.canDelete || this.deleting) return
    this.deleteError = ""
    dialog.showModal()
  }

  cancelDelete(event: Event): void {
    if (this.deleting) event.preventDefault()
  }

  deleteRecord(dialog: HTMLDialogElement): void {
    if (!this.canDelete || this.deleting) return
    const r = this.resource
    const destination = ["/explore", r.source_id]
    this.deleting = true
    this.deleteError = ""
    this.fastenApi.deleteResourceFhir(r.source_resource_type, r.source_resource_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.deleting = false
          dialog.close()
          if (this.resource === r) this.router.navigate(destination)
        },
        error: () => {
          this.deleting = false
          dialog.close()
          if (this.resource === r) {
            this.deleteError = "Could not delete this record. Try again, or check your records in Explore."
          }
        },
      })
  }

  ngOnInit(): void {
    this.route.paramMap.pipe(
      switchMap(params => {
        this.loading = true
        this.loadError = ''
        this.resource = null
        this.routeGeneration++
        this.relatedGroups = []
        this.relatedError = ''
        this.manualSourceId = ""
        this.deleteError = ""
        this.resetEdit()
        this.displayModel = null
        this.resourceTitle = ''
        this.resourceType = ''
        this.sourceOrPatientLabel = ''
        this.sourceId = params.get('source_id') || ''
        return forkJoin({
          resource: this.fastenApi.getResourceBySourceId(this.sourceId, params.get('resource_id') || ''),
          source: this.fastenApi.getSource(this.sourceId).pipe(catchError(() => of(null))),
          routeType: of(params.get('resource_type') || ''),
        }).pipe(catchError(() => {
          this.loadError = 'Could not load this record. It may have been removed or you may no longer have access. Try opening it again.'
          return of(null)
        }))
      }),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: result => {
        this.loading = false
        if (!result) return
        const {resource, source, routeType} = result
        this.resource = resource
        this.manualSourceId = source?.platform_type === "manual" && resource?.source_id === this.sourceId ? this.sourceId : ""
        this.resourceType = resource?.source_resource_type || routeType || ''

        try {
          const parsed = fhirModelFactory(resource.source_resource_type as ResourceType, resource)
          this.displayModel = parsed
        } catch (e) {
          console.error(e)
        }

        this.resourceTitle = resourceDetailCrumbTitle(resource, this.displayModel)
        this.loadRelated()

        const raw = (resource?.resource_raw || {}) as Record<string, any>
        const subject = raw['subject'] || raw['patient']
        const patientLabel = subject?.display
        // Prefer connected source name (Explore hierarchy); fall back to patient display when present.
        this.sourceOrPatientLabel =
          (source?.display && String(source.display).trim()) ||
          (patientLabel && String(patientLabel).trim()) ||
          (this.sourceId ? this.sourceId.slice(0, 8) : 'source')
      },
      error: () => {
        this.loading = false
        this.loadError = 'Could not load this record. Try opening it again.'
      },
    })
  }

}
