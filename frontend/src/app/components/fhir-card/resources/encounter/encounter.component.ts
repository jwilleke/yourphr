import {ChangeDetectorRef, Component, DestroyRef, EventEmitter, Input, OnInit, Output, ChangeDetectionStrategy, inject} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {NgbCollapseModule} from '@ng-bootstrap/ng-bootstrap';
import {CommonModule, DatePipe} from '@angular/common';
import {BadgeComponent} from '../../common/badge/badge.component';
import {TableComponent} from '../../common/table/table.component';
import {GlossaryLookupComponent} from '../../../glossary-lookup/glossary-lookup.component';
import {Router, RouterModule} from '@angular/router';
import {TableRowItem, TableRowItemDataType} from '../../common/table/table-row-item';
import {FhirCardEditableComponentInterface} from '../../fhir-card/fhir-card-component-interface';
import {EncounterModel} from '../../../../../lib/models/resources/encounter-model';
import { FastenDisplayModel } from 'src/lib/models/fasten/fasten-display-model';
import {ReferenceModel} from '../../../../../lib/models/datatypes/reference-model';
import {PatientNameService} from '../../../../services/patient-name.service';
import {displayFhirDate} from '../../../../../lib/utils/implant-date';

// Shown in place of a bare `Patient/<uuid>` while the name is looked up, and kept if the Patient
// record can't be read or carries no name. A label, never a guessed name.
export const PATIENT_REFERENCE_FALLBACK_LABEL = 'Patient record';

/** The calendar day a FHIR date/dateTime states, as written (no timezone shift), or undefined. */
function statedDay(value: string | undefined): string | undefined {
  return /^\d{4}-\d{2}-\d{2}/.exec(value || '')?.[0];
}

/** A record-keeping instant (meta.lastUpdated etc.) with its time of day, in the reader's timezone. */
function displayInstant(value: string | undefined): string {
  if (!value) { return ''; }
  return new DatePipe('en-US').transform(value, 'MMM d, y, h:mm a') || value;
}

@Component({
    imports: [NgbCollapseModule, CommonModule, BadgeComponent, TableComponent, GlossaryLookupComponent, RouterModule],
    selector: 'fhir-encounter',
    templateUrl: './encounter.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./encounter.component.scss']
})
export class EncounterComponent implements OnInit, FhirCardEditableComponentInterface {
  @Input() displayModel: EncounterModel | null
  @Input() showDetails = true
  @Input() isCollapsed = false
  @Input() isEditable = false

  @Output() unlinkRequested: EventEmitter<FastenDisplayModel> = new EventEmitter<FastenDisplayModel>()
  @Output() editRequested: EventEmitter<FastenDisplayModel> = new EventEmitter<FastenDisplayModel>()

  //these are used to populate the description of the resource. May not be available for all resources
  resourceCode?: string;
  resourceCodeSystem?: string;

  tableData: TableRowItem[] = []

  // Header date. One "Visit date" when the visit starts and ends on the same day (FollowMyHealth's
  // start == end), else "Started" in the header and an "Ended" row. Every date on the card goes
  // through displayFhirDate, so a date-only value is never shown raw or shifted a day.
  headerDateLabel = ''
  headerDate = ''

  private readonly destroyRef = inject(DestroyRef)
  private readonly patientNames = inject(PatientNameService)

  constructor(public changeRef: ChangeDetectorRef, public router: Router) { }

  ngOnInit(): void {
    // US Core Encounter Must-Support: type, class, status, period, participant, reasonCode,
    // hospitalization.dischargeDisposition, location. Each row is gated on presence (detect-don't-
    // require), so a conformant Encounter shows the full set and a sparse non-US-Core one shows only
    // what it has — the title fallback (model.display) keeps it from rendering blank.
    const participants = (this.displayModel?.participant || [])
      .map((p) => {
        const name = p.display || p.text || p.reference?.reference;
        if (!name) { return null; }
        return p.role ? `${p.role}: ${name}` : name;
      })
      .filter(Boolean) as string[];

    // US Core MS: subject (Patient). FollowMyHealth sends only `Patient/<uuid>` with no display, which
    // used to be the link text. Show the person's name from the Patient record in the same source;
    // until (or unless) that resolves, show a plain label rather than the FHIR id. The link target is
    // unchanged — the detail route resolves a `Patient/<id>` reference itself.
    const subject = this.displayModel?.subject
    const lookUpPatientName = !!subject?.reference && !subject.display && /^Patient\/[^/#]+$/.test(subject.reference)
    const patientRow: TableRowItem = {
      label: 'Patient',
      data: lookUpPatientName ? {...subject, display: PATIENT_REFERENCE_FALLBACK_LABEL} as ReferenceModel : subject,
      data_type: TableRowItemDataType.Reference,
      enabled: !!subject,
    }
    const assigners = this.displayModel?.identifier_assigners || []

    const start = this.displayModel?.period_start
    const end = this.displayModel?.period_end
    const sameDay = !!start && !!end && statedDay(start) === statedDay(end)
    this.headerDateLabel = start ? (sameDay || !end ? 'Visit date' : 'Started') : ''
    this.headerDate = start ? displayFhirDate(start) : ''
    const showEnded = !!end && !sameDay

    this.tableData = [
      patientRow,
      {
        label: 'Type',
        data: this.displayModel?.encounter_type?.[0],
        data_type: TableRowItemDataType.CodableConcept,
        enabled: !!this.displayModel?.encounter_type?.[0],
      },
      {
        // US Core MS: serviceType
        label: 'Service type',
        data: this.displayModel?.service_type,
        data_type: TableRowItemDataType.CodableConcept,
        enabled: !!this.displayModel?.service_type,
      },
      {
        label: 'Class',
        data: this.displayModel?.resource_class,
        enabled: !!this.displayModel?.resource_class,
      },
      {
        label: 'Status',
        data: this.displayModel?.status_label,
        enabled: !!this.displayModel?.status_label,
      },
      {
        label: 'Reason',
        data: this.displayModel?.reasonCode?.[0],
        data_type: TableRowItemDataType.CodableConcept,
        enabled: !!this.displayModel?.reasonCode?.[0],
      },
      {
        label: 'Participants',
        data: participants.join(', '),
        enabled: participants.length > 0,
      },
      {
        label: 'Discharge disposition',
        data: this.displayModel?.discharge_disposition,
        data_type: TableRowItemDataType.CodableConcept,
        enabled: !!this.displayModel?.discharge_disposition,
      },
      {
        label: 'Location',
        data: this.displayModel?.location_display,
        enabled: !!this.displayModel?.location_display,
      },
      {
        // Only when the visit ended on a different day than it started (or has no start).
        label: 'Ended',
        data: displayFhirDate(end),
        enabled: showEnded,
      },
      {
        // identifier[].assigner.display — e.g. "FollowMyHealth". Names only; identifier values stay in Show Raw.
        label: 'Record from',
        data: assigners.join(', '),
        enabled: assigners.length > 0,
      },
      {
        label: 'First recorded',
        data: displayInstant(this.displayModel?.first_recorded),
        enabled: !!this.displayModel?.first_recorded,
      },
      {
        // US Core MS: meta.lastUpdated (#281)
        label: 'Last updated',
        data: displayInstant(this.displayModel?.meta_last_updated),
        enabled: !!this.displayModel?.meta_last_updated,
      },
    ];

    if (lookUpPatientName) {
      this.patientNames.nameFor(this.displayModel?.source_id, subject.reference)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((name) => {
          if (!name) { return }
          patientRow.data = {...subject, display: name} as ReferenceModel
          this.changeRef.markForCheck()
        })
    }
  }
  markForCheck(){
    this.changeRef.markForCheck()
  }

  onUnlinkClicked() {
    this.unlinkRequested.emit(this.displayModel)
  }

  onEditClicked() {
    this.editRequested.emit(this.displayModel)
  }
}
