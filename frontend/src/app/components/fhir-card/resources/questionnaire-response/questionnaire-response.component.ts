import {ChangeDetectorRef, Component, Input, OnInit, ChangeDetectionStrategy, DestroyRef, inject} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {NgbCollapseModule} from '@ng-bootstrap/ng-bootstrap';
import {CommonModule} from '@angular/common';
import {BadgeComponent} from '../../common/badge/badge.component';
import {TableComponent} from '../../common/table/table.component';
import {Router, RouterModule} from '@angular/router';
import {FhirCardComponentInterface} from '../../fhir-card/fhir-card-component-interface';
import {TableRowItem, TableRowItemDataType} from '../../common/table/table-row-item';
import {QuestionnaireResponseItem, QuestionnaireResponseModel} from '../../../../../lib/models/resources/questionnaire-response-model';
import {ReferenceDisplayService, ResolvedReference, isPersonReference, referenceFallbackLabel, referenceLabelFromResource} from '../../../../services/reference-display.service';

@Component({
    imports: [NgbCollapseModule, CommonModule, BadgeComponent, TableComponent, RouterModule],
    selector: 'fhir-questionnaire-response',
    templateUrl: './questionnaire-response.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./questionnaire-response.component.scss']
})
export class QuestionnaireResponseComponent implements OnInit, FhirCardComponentInterface {
  @Input() displayModel: QuestionnaireResponseModel
  @Input() showDetails = true
  @Input() isCollapsed = false

  tableData: TableRowItem[] = []
  private readonly referenceDisplay = inject(ReferenceDisplayService)
  private readonly destroyRef = inject(DestroyRef)
  private readonly resolved = new Map<string, ResolvedReference>()

  constructor(public changeRef: ChangeDetectorRef, public router: Router) { }

  ngOnInit(): void {
    if (!this.displayModel) { return }
    this.tableData.push(
      {label: 'Questionnaire', data: this.displayModel?.questionnaire, enabled: !!this.displayModel?.questionnaire},
      {label: 'Subject', data: this.displayModel?.subject, data_type: TableRowItemDataType.Reference, enabled: !!this.displayModel?.subject},
      {label: 'Authored', data: this.displayModel?.authored, enabled: !!this.displayModel?.authored},
      {label: 'Author', data: this.displayModel?.author, data_type: TableRowItemDataType.Reference, enabled: !!this.displayModel?.author},
    )
    const refs = new Set<string>()
    const collect = (items: QuestionnaireResponseItem[]) => {
      for (const item of items || []) {
        for (const ref of item.answerReferences || []) {
          if (ref?.reference && referenceFallbackLabel(ref.reference)) { refs.add(ref.reference) }
        }
        collect(item.items)
      }
    }
    collect(this.displayModel.items)
    for (const reference of refs) {
      this.referenceDisplay.resolve(this.displayModel.source_id, reference)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((found) => {
          if (found) { this.resolved.set(reference, found); this.changeRef.markForCheck() }
        })
    }
  }

  answerText(item: QuestionnaireResponseItem, index: number): string {
    const ref = item.answerReferences?.[index]
    if (!ref) { return item.answers[index] }
    const found = this.resolved.get(ref.reference)?.label
    if (found && isPersonReference(ref.reference)) {
      const detail = ref.display?.trim()
      return detail && detail.toLowerCase() !== found.toLowerCase() ? found + ' (' + detail + ')' : found
    }
    if (ref.display) { return ref.display }
    if (found) { return found }
    if (ref.reference.startsWith('#')) {
      const local = (this.displayModel.contained || []).find((r: any) => r && '#' + r.id === ref.reference)
      const label = referenceLabelFromResource(local)
      if (label) { return label }
    }
    return referenceFallbackLabel(ref.reference) || item.answers[index]
  }

  answerLink(item: QuestionnaireResponseItem, index: number): string[] | null {
    const ref = item.answerReferences?.[index]
    const found = ref ? this.resolved.get(ref.reference) : undefined
    if (!found) { return null }
    return ['/explore', String(this.displayModel.source_id), 'resource', found.reference]
  }

  markForCheck(){
    this.changeRef.markForCheck()
  }
}
