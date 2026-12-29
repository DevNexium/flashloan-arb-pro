/** Shared presentation components for the desktop workspaces. */
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function emptyState(message: string): HTMLDivElement {
  return element('div', 'empty', message);
}

function metric(label: string, value: string): HTMLDivElement {
  const row = element('div');
  row.append(element('span', 'card-label', label), element('strong', 'num', value));
  return row;
}

type ActivityEntryProps = {
  title: string;
  date: string;
  status: string;
  tone: string;
  profit: string;
  gas: string;
  link?: HTMLElement | null;
};

export function activityEntry(props: ActivityEntryProps): HTMLElement {
  const card = element('article', 'activity-entry');
  const header = element('div', 'activity-entry-head');
  const identity = element('div');
  identity.append(element('strong', '', props.title), element('div', 'cell-sub-line', props.date));
  header.append(identity, element('span', `badge ${props.tone}`, props.status));
  const metrics = element('div', 'activity-metrics');
  metrics.append(metric('Realised P&L', props.profit), metric('Gas fee', props.gas));
  card.append(header, metrics);
  if (props.link) card.append(props.link);
  return card;
}

export function balanceRow(symbol: string, amount: string): HTMLDivElement {
  const row = element('div', 'wallet-balance-row');
  row.append(element('span', '', symbol), element('strong', 'num', amount));
  return row;
}
