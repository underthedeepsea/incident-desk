'use strict';

const incidentReportData = ((D, F) => {
  const clusterFields = {
    pd: ['资源池集群', '用户集群'],
    hybrid: ['集群名称（ARMS）'],
    gpu: ['资源池集群']
  };
  function cluster(record) {
    return clusterFields[record.source].map((field) => D.valueOf(record, field).trim()).find(Boolean) || '';
  }

  function sourceInstant(value) {
    const date = D.datePart(value);
    const clock = /^[\d/.-]+[ Tt]+(\d{1,2}:\d{2}:\d{2})(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/iu.exec(value.trim());
    // A date or a minute alone cannot establish a window measured in seconds.
    if (!date || !clock || !D.timePart(value)) return NaN;
    return Date.parse(date + 'T' + clock[1].padStart(8, '0') + (clock[2] ?? '') + (clock[3] || '+08:00'));
  }

  function matches(record, filters, owner = '') {
    if (filters.source && filters.source !== record.source) return false;
    if (filters.status && filters.status !== record.work.status) return false;
    if (filters.priority && filters.priority !== record.work.priority) return false;
    const term = (filters.query ?? '').trim().toLocaleLowerCase();
    return !term || [D.sources[record.source].short, record.work.impact, owner, ...Object.values(record.fields)]
      .some((value) => value.toLocaleLowerCase().includes(term));
  }

  function summarize(records, { start, end }, asOf) {
    const days = new Map();
    for (let date = start; date <= end; date = D.shiftDay(date, 1)) {
      days.set(date, { date, added: [], closed: [], bySource: Object.fromEntries(Object.keys(D.sources).map((key) => [key, 0])), rows: [] });
    }
    for (const record of records) {
      const occurred = D.getTime(record, 'start');
      const date = F.sourceDay(occurred);
      const opened = days.get(date);
      const closures = new Map();
      for (const event of record.work.history) {
        if (event.type !== 'close' || !Number.isFinite(event.at) || event.at > asOf) continue;
        const closeDay = F.day(event.at);
        if (days.has(closeDay) && (!closures.has(closeDay) || event.at > closures.get(closeDay))) closures.set(closeDay, event.at);
      }
      const row = { record, occurred };
      if (opened) {
        opened.added.push(record);
        opened.bySource[record.source] += 1;
        opened.rows.push({ ...row, added: true, closedAt: closures.get(date) });
      }
      for (const [closeDay, at] of closures) {
        const closed = days.get(closeDay);
        closed.closed.push(record);
        if (closeDay !== date) closed.rows.push({ ...row, added: false, closedAt: at });
      }
    }
    return [...days.values()];
  }

  function candidates(records, filters, seconds, excluded) {
    const clusters = new Map();
    for (const record of records) {
      if (excluded.has(record.uid)) continue;
      const key = cluster(record).toLocaleLowerCase();
      const at = sourceInstant(D.getTime(record, 'start'));
      if (!key || !Number.isFinite(at)) continue;
      const date = F.day(at);
      if (date < filters.start || date > filters.end) continue;
      if (!clusters.has(key)) clusters.set(key, []);
      clusters.get(key).push({ record, at });
    }
    const groups = [];
    for (const list of clusters.values()) {
      list.sort((a, b) => a.at - b.at || a.record.uid.localeCompare(b.record.uid));
      let first = 0;
      while (first < list.length) {
        let end = first + 1;
        while (end < list.length && list[end].at - list[first].at <= 1000 * seconds) end += 1;
        if (end - first > 1) {
          const members = list.slice(first, end);
          groups.push({
            cluster: cluster(members[0].record), members, seconds,
            span: (members.at(-1).at - members[0].at) / 1000,
            key: JSON.stringify([seconds, ...members.map(({ record }) => record.uid)])
          });
        }
        first = end;
      }
    }
    return groups.sort((a, b) => b.members[0].at - a.members[0].at || a.cluster.localeCompare(b.cluster));
  }

  function csv(rows) {
    const encode = (value) => {
      let text = String(value ?? '');
      if (typeof value === 'string' && (/^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(text))) text = "'" + text;
      return /[",\r\n]/u.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
    };
    return '\uFEFF' + rows.map((row) => row.map(encode).join(',')).join('\r\n') + '\r\n';
  }
  const stamp = (at) => F.auditStamp(at).slice(0, 19);
  return { candidates, cluster, csv, matches, sourceInstant, stamp, summarize };
})(typeof module === 'object' && module.exports ? require('./data.js') : window.IncidentData,
   typeof module === 'object' && module.exports ? require('./workflow.js') : window.IncidentFlow);

if (typeof module === 'object' && module.exports) module.exports = incidentReportData;
else window.IncidentReportData = incidentReportData;
