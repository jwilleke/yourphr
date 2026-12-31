import {ChangeDetectorRef, Component, DestroyRef, Input, OnInit, ChangeDetectionStrategy, inject} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {ReferenceListItem, TableRowItem, TableRowItemDataType} from './table-row-item';
import {ReferenceDisplayService, isPersonReference, referenceFallbackLabel} from '../../../../services/reference-display.service';
import {DateFormatPreferenceService} from '../../../../services/date-format-preference.service';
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
  // References whose target was read successfully. Only these relative references become links.
  stored: Record<string, boolean> = {}

  private readonly referenceDisplay = inject(ReferenceDisplayService)
  private readonly dateFormat = inject(DateFormatPreferenceService)
  private readonly destroyRef = inject(DestroyRef)
  private readonly changeRef = inject(ChangeDetectorRef)

  constructor() { }

  ngOnInit(): void {
    this.dateFormat.ensureLoaded()
    this.dateFormat.format$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.changeRef.markForCheck())
    this.tableData = [...this.tableData, ...this.recordFactRows()].filter((item) => {return item.enabled})
    for (const reference of this.referencesToResolve()) {
      this.referenceDisplay.resolve(this.displayModel?.source_id, reference)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((found) => {
          if (!found) { return }
          this.stored = {...this.stored, [reference]: true}
          if (found.label) { this.resolved = {...this.resolved, [reference]: found.label} }
          if (found.reference !== reference) {
            this.resolvedTarget = {...this.resolvedTarget, [reference]: found.reference}
          }
          this.changeRef.markForCheck()
        })
    }
  }

  /**
   * A plain row's text. A FHIR date/dateTime/instant shows in the person's Date Format (ISO, exactly
   * as sent, unless they chose otherwise) at the precision the source sent; anything else as sent.
   */
  displayValue(data: any): any {
    return this.dateFormat.format(data)
  }

  /**
   * A reference link's text: the display the record itself sent; else the name read from the
   * referenced record; else a plain "Patient record"-style label; never a raw FHIR id when the
   * reference is a relative Type/id. (Non-relative references keep their old text.)
   */
  referenceText(ref: {reference?: string, display?: string} | null | undefined): string {
    if (!ref) { return '' }
    if (ref.reference && this.resolved[ref.reference] && isPersonReference(ref.reference)) {
      return this.resolved[ref.reference]
    }
    return ref.display || (ref.reference && this.resolved[ref.reference]) ||
      referenceFallbackLabel(ref.reference) || ref.reference || ''
  }

  /** The inline text the referring record sent, kept beside a different resolved person name. */
  inlineDetail(ref: {reference?: string, display?: string} | null | undefined, role?: string): string {
    const display = ref?.display?.trim()
    if (!display || !ref?.reference || !this.resolved[ref.reference] || !isPersonReference(ref.reference)) { return '' }
    const same = (a: string | undefined) => !!a && a.trim().toLowerCase() === display.toLowerCase()
    return same(this.resolved[ref.reference]) || same(role) ? '' : display
  }


  /**
   * Facts every record can carry (RecordFacts, read from the raw resource), appended to EVERY card
   * the same way: a vendor's own status beside the card's FHIR status, notes, "Record from" (the
   * identifier assigner, e.g. FollowMyHealth) and "Last updated" (meta.lastUpdated). A card that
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
      {label: 'Last updated', data: facts.last_updated, enabled: !!facts.last_updated && !has('Last updated')},
    ]
    return rows
  }

  /** The reference a link should route to: the resolved one when the written one doesn't open. */
  linkTarget(reference: string | undefined): string {
    return (reference && this.resolvedTarget[reference]) || reference || ''
  }

  /** Whether a list item's reference can be routed to (a relative Type/id of a stored record). */
  isLinkable(item: ReferenceListItem): boolean {
    return !!referenceFallbackLabel(item?.reference) && !!this.stored[item.reference!]
  }

  /** A relative reference is a link only to a stored record; other identifiers keep their link. */
  canOpen(reference: string | undefined): boolean {
    if (!reference) { return false }
    return referenceFallbackLabel(reference) ? !!this.stored[reference] : true
  }

  private referencesToResolve(): string[] {
    const refs = new Set<string>()
    for (const row of this.tableData || []) {
      if (row.data_type === TableRowItemDataType.Reference) {
        const ref = row.data as {reference?: string, display?: string}
        if (ref?.reference && referenceFallbackLabel(ref.reference)) { refs.add(ref.reference) }
      } else if (row.data_type === TableRowItemDataType.ReferenceList) {
        for (const item of (row.data as ReferenceListItem[]) || []) {
          if (item?.reference && referenceFallbackLabel(item.reference)) { refs.add(item.reference) }
        }
      }
    }
    return [...refs]
  }

}
