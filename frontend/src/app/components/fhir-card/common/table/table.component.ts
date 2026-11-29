import {ChangeDetectorRef, Component, DestroyRef, Input, OnInit, ChangeDetectionStrategy, inject} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {ReferenceListItem, TableRowItem, TableRowItemDataType} from './table-row-item';
import {ReferenceDisplayService, referenceFallbackLabel} from '../../../../services/reference-display.service';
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
    this.tableData = this.tableData.filter((item) => {return item.enabled})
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
