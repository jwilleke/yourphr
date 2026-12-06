import {Component, OnInit, ChangeDetectionStrategy, inject} from '@angular/core';
import {CommonModule} from '@angular/common';
import {RouterModule} from '@angular/router';
import {NgbCollapseModule} from '@ng-bootstrap/ng-bootstrap';
import {FastenApiService} from '../../services/fasten-api.service';
import {DateFormatPreferenceService} from '../../services/date-format-preference.service';
import {SdohCoding, SdohFinding, SdohGroup} from '../../models/fasten/sdoh-finding';
import {LoadingSpinnerComponent} from '../../components/loading-spinner/loading-spinner.component';

export interface FindingCard {
  group: SdohGroup;
  findings: SdohFinding[];
}

// What put a record in its card — said on the card, so a grouping is never mistaken for a finding.
const BASIS_TEXT: Record<SdohGroup['basis'], string> = {
  'sdohcc-category': 'Grouped by the SDOH domain your provider recorded',
  'us-core-profile': 'Grouped by the US Core profile the record follows',
  'loinc-group': 'Grouped by its LOINC code (LOINC SDOH group LG51306-5)',
  'us-core-category': 'Social problems and health concerns from your provider',
  'none': 'No SDOH domain or code was recorded for these',
};

// The patient-facing "Clinical & Social History Findings" view (#1113): the social-history and SDOH
// records your providers sent (US Core SDOH, https://www.hl7.org/fhir/us/core/sdoh.html), as the
// backend gathers and groups them (GET /secure/social-history/findings). The frontend does not
// re-derive: it renders the cards and rows, and shows '-' for whatever the source did not state —
// a status, a date or a code. Nothing is added. Laid out like Current Medications.
@Component({
  standalone: true,
  imports: [CommonModule, RouterModule, NgbCollapseModule, LoadingSpinnerComponent],
  selector: 'app-social-history',
  templateUrl: './social-history.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./social-history.component.scss'],
})
export class SocialHistoryComponent implements OnInit {
  private readonly fastenApi = inject(FastenApiService);
  private readonly dateFormat = inject(DateFormatPreferenceService);

  loading = true;
  errored = false;
  cards: FindingCard[] = [];
  total = 0;
  collapsed: Record<string, boolean> = {};
  expanded: Record<string, boolean> = {};

  ngOnInit(): void {
    this.dateFormat.ensureLoaded();
    this.fastenApi.getSdohFindings().subscribe({
      next: (rows) => {
        this.cards = SocialHistoryComponent.toCards(rows || []);
        this.total = (rows || []).length;
        this.loading = false;
      },
      error: () => {
        this.errored = true;
        this.loading = false;
      },
    });
  }

  /** One card per group, in the backend's group order; rows keep the backend's order. */
  static toCards(rows: SdohFinding[]): FindingCard[] {
    const byKey = new Map<string, FindingCard>();
    for (const row of rows) {
      const key = row.group?.key || 'other';
      let card = byKey.get(key);
      if (!card) {
        card = {group: row.group || {key: 'other', label: 'Other', order: 999, basis: 'none'}, findings: []};
        byKey.set(key, card);
      }
      card.findings.push(row);
    }
    return [...byKey.values()].sort((a, b) => a.group.order - b.group.order);
  }

  basisText(group: SdohGroup): string {
    return BASIS_TEXT[group.basis] || '';
  }

  rowKey(f: SdohFinding): string {
    return `${f.sourceId}/${f.sourceResourceType}/${f.sourceResourceId}`;
  }

  toggleCard(key: string): void {
    this.collapsed[key] = !this.collapsed[key];
  }

  toggleExpanded(key: string): void {
    this.expanded[key] = !this.expanded[key];
  }

  /** A source date in the person's Date Format (ISO when unset), at the precision it was sent. */
  date(value: string | undefined): string {
    return value ? String(this.dateFormat.format(value)) : '-';
  }

  /** "LOINC 72166-2" — the system and code exactly as provided. */
  codeLabel(c: SdohCoding): string {
    return `${c.system} ${c.code}`;
  }

  partLabel(f: SdohFinding, c: SdohCoding): string {
    if (c.part === 'value') return 'Answer';
    return f.sourceResourceType === 'Observation' ? 'Question / finding' : 'Finding';
  }

  statusBadgeClass(status: string): string {
    switch (status) {
      case 'Active': return 'text-bg-warning';
      case 'Remission': return 'text-bg-info';
      case 'Resolved': return 'text-bg-secondary';
      default: return 'text-bg-light';
    }
  }
}
