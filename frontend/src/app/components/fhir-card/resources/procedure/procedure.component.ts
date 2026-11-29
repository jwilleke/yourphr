import {ChangeDetectorRef, Component, EventEmitter, Input, OnInit, Output, ChangeDetectionStrategy} from '@angular/core';
import {FhirCardEditableComponentInterface} from '../../fhir-card/fhir-card-component-interface';
import {ReferenceListItem, TableRowItem, TableRowItemDataType} from '../../common/table/table-row-item';
import {CodingModel} from '../../../../../lib/models/datatypes/coding-model';
import {Router, RouterModule} from '@angular/router';
import {ProcedureModel} from '../../../../../lib/models/resources/procedure-model';
import {NgbCollapseModule} from "@ng-bootstrap/ng-bootstrap";
import {CommonModule} from "@angular/common";
import {BadgeComponent} from "../../common/badge/badge.component";
import {TableComponent} from "../../common/table/table.component";
import {GlossaryLookupComponent} from '../../../glossary-lookup/glossary-lookup.component';
import { FastenDisplayModel } from 'src/lib/models/fasten/fasten-display-model';
import {displayFhirDate} from '../../../../../lib/utils/implant-date';

/** Title comparison key: case-insensitive, whitespace-collapsed, a trailing "(CODE)" ignored. */
function normalizeTitle(value: string | undefined): string {
  return (value || '').replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

@Component({
    imports: [NgbCollapseModule, CommonModule, BadgeComponent, TableComponent, GlossaryLookupComponent, RouterModule],
    selector: 'fhir-procedure',
    templateUrl: './procedure.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./procedure.component.scss']
})
export class ProcedureComponent implements OnInit, FhirCardEditableComponentInterface {
  displayDate = displayFhirDate;
  @Input() displayModel: ProcedureModel | null
  @Input() showDetails = true
  @Input() isCollapsed = false
  @Input() isEditable = false
  
  @Output() unlinkRequested: EventEmitter<FastenDisplayModel> = new EventEmitter<FastenDisplayModel>()
  @Output() editRequested: EventEmitter<FastenDisplayModel> = new EventEmitter<FastenDisplayModel>()

  //these are used to populate the description of the resource. May not be available for all resources
  resourceCode?: string;
  resourceCodeSystem?: string;

  tableData: TableRowItem[] = []
  notes: string[] = []   // note[].text, shown under the table with the record's own line breaks

  constructor(public changeRef: ChangeDetectorRef, public router: Router) {}

  ngOnInit(): void {

    //medline only supports CPT procedure codes - "http://www.ama-assn.org/go/cpt", "2.16.840.1.113883.6.12"
    for(const coding of this.displayModel?.coding ?? []){
      if(coding.system == "http://www.ama-assn.org/go/cpt" ||  coding.system == "2.16.840.1.113883.6.12"){
        this.resourceCode = coding.code
        this.resourceCodeSystem = coding.system
        break
      }
    }

    // "Identification" used to list every coding — usually just the title again. Keep only codings
    // that say something the heading doesn't.
    const titleKey = normalizeTitle(this.displayModel?.display)
    const extraCodings: CodingModel[] = (this.displayModel?.coding || [])
      .filter((c) => !!c?.display && normalizeTitle(c.display) !== titleKey)

    const performers: ReferenceListItem[] = this.displayModel?.performers || []
    const assigners = this.displayModel?.identifier_assigners || []
    // Name whoever states the source status ("FollowMyHealth lists it as"), else a neutral "Source".
    const sourceStatusLabel = `${assigners[0] || 'Source'} lists it as`
    this.notes = this.displayModel?.note_texts || []

    this.tableData = [
      {
        // US Core MS: subject (Patient). A bare `Patient/<uuid>` (FollowMyHealth) reads as the person's
        // name, resolved by the shared table from the Patient record in the same source.
        label: 'Patient',
        data: this.displayModel?.subject,
        data_type: TableRowItemDataType.Reference,
        enabled: !!this.displayModel?.subject,
      },
      {
        // Procedure.encounter — the visit this was part of; the shared table labels it from that
        // Encounter record ("Visit · Mar 5, 2026 · <place>"), else "Visit record".
        label: 'Visit',
        data: this.displayModel?.encounter,
        data_type: TableRowItemDataType.Reference,
        enabled: !!this.displayModel?.encounter?.reference,
      },
      {
        // The FHIR status in plain words. Shown even when "Unknown": that is what the record says.
        label: 'Status',
        data: this.displayModel?.status_label,
        enabled: !!this.displayModel?.status_label,
      },
      {
        // The source's own status (FollowMyHealth "Resolved") — a separate fact, never substituted
        // for the FHIR status above.
        label: sourceStatusLabel,
        data: this.displayModel?.source_status,
        enabled: !!this.displayModel?.source_status,
      },
      {
        label: 'Performed by',
        data: performers,
        data_type: TableRowItemDataType.ReferenceList,
        enabled: performers.length > 0,
      },
      {
        // recorder/asserter: a named Practitioner, or the Patient (self-reported). Resolved by the
        // shared table from that record in the same source; absent → no row. Never invented.
        label: 'Recorded by',
        data: this.displayModel?.recorder,
        data_type: TableRowItemDataType.Reference,
        enabled: !!(this.displayModel?.recorder?.reference || this.displayModel?.recorder?.display),
      },
      {
        label: 'Reported by',
        data: this.displayModel?.asserter,
        data_type: TableRowItemDataType.Reference,
        enabled: !!(this.displayModel?.asserter?.reference || this.displayModel?.asserter?.display),
      },
      {
        label: 'Ended',
        data: displayFhirDate(this.displayModel?.performed_period_end),
        enabled: !!this.displayModel?.performed_period_end &&
          this.displayModel?.performed_period_end?.slice(0, 10) !== this.displayModel?.performed_period_start?.slice(0, 10),
      },
      {
        label: 'Category',
        data: this.displayModel?.category,
        data_type: TableRowItemDataType.Coding,
        enabled: !!this.displayModel?.category,
      },
      {
        // US Core MS: reasonCode (why the procedure was performed). reason_code is an array of
        // CodeableConcept; show the first.
        label: 'Reason procedure performed',
        data: this.displayModel?.reason_code?.[0],
        data_type: TableRowItemDataType.CodableConcept,
        enabled: this.displayModel?.has_reason_code,
      },
      {
        label: 'Location',
        data: this.displayModel?.location_reference,
        data_type: TableRowItemDataType.Reference,
        enabled: !!this.displayModel?.location_reference,
      },
      {
        label: 'The result of procedure',
        data: this.displayModel?.outcome,
        data_type: TableRowItemDataType.CodableConcept,
        enabled: !!this.displayModel?.outcome,
      },
      {
        label: 'Device',
        data: this.displayModel?.focal_device,
        data_type: TableRowItemDataType.Reference,
        enabled: !!this.displayModel?.focal_device,
      },
      {
        label: 'Also coded as',
        data: extraCodings,
        data_type: TableRowItemDataType.CodingList,
        enabled: extraCodings.length > 0,
      },
      {
        // identifier[].assigner.display — names only; identifier values stay in Show Raw.
        label: 'Record from',
        data: assigners.join(', '),
        enabled: assigners.length > 0,
      },
    ];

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
