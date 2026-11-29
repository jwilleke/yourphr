import {ChangeDetectorRef, Component, DestroyRef, Input, OnInit, ChangeDetectionStrategy, inject} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {ReferenceListItem, TableRowItem, TableRowItemDataType} from './table-row-item';
import {ReferenceDisplayService, referenceFallbackLabel} from '../../../../services/reference-display.service';
import {displayFhirDate} from '../../../../../lib/utils/implant-date';
import {DatePipe} from '@angular/common';

// A FHIR date or dateTime as a whole value ("2026-03-18", "2026-03", "2026-03-18T13:28:34Z"). A bare
// year is NOT matched — "2026" in a string row may be anything.
const FHIR_DATE = /^\d{4}-\d{2}(-\d{2})?$/;
const FHIR_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

/** A record-keeping instant with its time of day, in the reader's timezone. */
export function displayInstant(value: string | undefined): string {
  if (!value) { return ''; }
  return new DatePipe('en-US').transform(value, 'MMM d, y, h:mm a') || value;
}

/**
 * One date format on every card. A string row whose whole value is a FHIR date is shown at the
 * precision it states (Mar 18, 2026 / Mar 2026 — never shifted a day); a dateTime with its time.
 * Anything else is shown exactly as given.
 */
export function displayTableValue(value: any): any {
  if (typeof value !== 'string') { return value; }
  if (FHIR_DATE.test(value)) { return displayFhirDate(value); }
  if (FHIR_DATETIME.test(value)) { return displayInstant(value); }
  return value;
}
import {FastenDisplayModel} from '../../../../../lib/models/fasten/fasten-display-model';
import {CommonModule} from "@angular/common";
import {CodingComponent} from "../../datatypes/coding/coding.component";
import {Router, RouterModule} from "@angular/router";
import {CodableConceptComponent} from '../../datatypes/codable-concept/codable-concept.component';

@Component({
    imports: [CommonModule, CodingComponent, RouterModule, CodableConceptComponent],
    providers: [RouterModule],
    selector: 'fhir-ui-table',
    templateUrl: './table.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./table.component.scss']
})
export class TableComponent implements OnInit {
  @Input() tableData: TableRowItem[] = []
  @Input() displayModel: FastenDisplayModel

  // Labels resolved from the referenced record in the same source, keyed by reference — so a bare
  // `Patient/<uuid>` (FollowMyHealth sends no display) reads as the person's name on every card.
  resolved: Record<string, string> = {}
  // Where a reference really opens, when that differs from what the record wrote — a FollowMyHealth
  // compound `Encounter/{patientId}_{id}` opens as `Encounter/{id}` (#196).
  resolvedTarget: Record<string, string> = {}

  private readonly referenceDisplay = inject(ReferenceDisplayService)
  private readonly destroyRef = inject(DestroyRef)
  private readonly changeRef = inject(ChangeDetectorRef)

  constructor() { }

  ngOnInit(): void {
    this.tableData = [...this.tableData, ...this.recordFactRows()].filter((item) => {return item.enabled})
    for (const reference of this.referencesToResolve()) {
      this.referenceDisplay.resolve(this.displayModel?.source_id, reference)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((found) => {
          if (!found?.label) { return }
          this.resolved = {...this.resolved, [reference]: found.label}
          if (found.reference !== reference) {
            this.resolvedTarget = {...this.resolvedTarget, [reference]: found.reference}
          }
          this.changeRef.markForCheck()
        })
    }
  }

  /**
   * A reference link's text: the display the record itself sent; else the name read from the
   * referenced record; else a plain "Patient record"-style label; never a raw FHIR id when the
   * reference is a relative Type/id. (Non-relative references keep their old text.)
   */
  referenceText(ref: {reference?: string, display?: string} | null | undefined): string {
    if (!ref) { return '' }
    return ref.display || (ref.reference && this.resolved[ref.reference]) ||
      referenceFallbackLabel(ref.reference) || ref.reference || ''
  }

  displayValue = displayTableValue
  displayInstant = displayInstant

  /**
   * Facts every record can carry (RecordFacts, read from the raw resource), appended to EVERY card
   * the same way: a vendor's own status beside the card's FHIR status, notes, "Record from" (the
   * identifier assigner, e.g. FollowMyHealth), "First recorded" and "Last updated". A card that
   * already shows one of these (same label; for notes, any "Note…" row) keeps its own row.
   */
  private recordFactRows(): TableRowItem[] {
    const facts = this.displayModel?.record_facts
    if (!facts) { return [] }
    const shown = new Set((this.tableData || []).filter((r) => r.enabled !== false).map((r) => (r.label || '').toLowerCase()))
    const has = (label: string) => shown.has(label.toLowerCase())
    const hasNotes = [...shown].some((l) => l.startsWith('note'))
    const assigners = facts.assigners || []
    const sourceStatusLabel = `${assigners[0] || 'Source'} lists it as`
    const rows: TableRowItem[] = [
      {label: sourceStatusLabel, data: facts.source_status, enabled: !!facts.source_status && !has(sourceStatusLabel)},
      {label: 'Notes', data: facts.notes, data_type: TableRowItemDataType.Notes, enabled: !!facts.notes?.length && !hasNotes},
      {label: 'Record from', data: assigners.join(', '), enabled: assigners.length > 0 && !has('Record from')},
      {label: 'First recorded', data: facts.first_recorded, data_type: TableRowItemDataType.Instant, enabled: !!facts.first_recorded && !has('First recorded')},
      {label: 'Last updated', data: facts.last_updated, data_type: TableRowItemDataType.Instant, enabled: !!facts.last_updated && !has('Last updated')},
    ]
    return rows
  }

  /** The reference a link should route to: the resolved one when the written one doesn't open. */
  linkTarget(reference: string | undefined): string {
    return (reference && this.resolvedTarget[reference]) || reference || ''
  }

  /** Whether a list item's reference can be routed to (a relative Type/id). */
  isLinkable(item: ReferenceListItem): boolean {
    return !!referenceFallbackLabel(item?.reference)
  }

  private referencesToResolve(): string[] {
    const refs = new Set<string>()
    for (const row of this.tableData || []) {
      if (row.data_type === TableRowItemDataType.Reference) {
        const ref = row.data as {reference?: string, display?: string}
        if (ref?.reference && !ref.display) { refs.add(ref.reference) }
      } else if (row.data_type === TableRowItemDataType.ReferenceList) {
        for (const item of (row.data as ReferenceListItem[]) || []) {
          if (item?.reference && !item.display) { refs.add(item.reference) }
        }
      }
    }
    return [...refs]
  }

}
