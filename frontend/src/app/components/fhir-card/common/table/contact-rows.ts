import {TableRowItem} from './table-row-item';

const LABELS: Record<string, string> = {
  phone: 'Phone',
  email: 'Email',
  fax: 'Fax',
  pager: 'Pager',
  url: 'Website',
  sms: 'Text message',
  other: 'Other contact',
};

/** Contact details exactly as recorded, each labeled by the kind of contact it is. */
export function contactRows(telecom: ({system?: string, value?: string, use?: string} | null)[] | undefined): TableRowItem[] {
  const rows: TableRowItem[] = [];
  for (const contact of telecom || []) {
    if (!contact?.value) { continue; }
    const system = contact.system || '';
    const label = Object.prototype.hasOwnProperty.call(LABELS, system) ? LABELS[system] : (system || 'Contact');
    rows.push({label, data: contact.value, enabled: true});
  }
  return rows;
}
