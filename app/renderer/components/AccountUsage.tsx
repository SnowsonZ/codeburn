import { Fragment, useState } from 'react'

import { localeTag, t } from '../i18n'
import { formatCompact } from '../lib/format'
import { providerLabel } from '../lib/providers'
import type { AccountRef, AccountUsage, SessionAccountUsage, UsageAmounts } from '../lib/types'
import { Icon } from './icons'
import { ProviderLogo } from './ProviderLogo'
import { PricedAmount } from './SpeedUsage'

export function accountLabel(row: Pick<AccountRef, 'id' | 'label'>): string {
  if (row.id === 'family:unknown') return t('families.unknown')
  return row.id === 'unattributed' ? t('shell.account.unattributed') : row.label
}

function Amounts({ row }: { row: UsageAmounts }) {
  return (
    <>
      <td>{row.calls.toLocaleString(localeTag())}
        {!!row.dailyOnlyCalls && <small className="account-carried">{t('accounts.dailyOnly', { count: row.dailyOnlyCalls })}</small>}
      </td>
      <td title={row.tokens.toLocaleString(localeTag())}>{formatCompact(row.tokens)}</td>
      <td><PricedAmount value={row.costUSD} pending={!!row.unpricedCalls} /></td>
    </>
  )
}

function Columns({ session = false, family }: { session?: boolean; family: boolean }) {
  return (
    <thead><tr>
      <th>{family ? t(session ? 'families.label' : 'families.source') : t(session ? 'shell.account.ariaLabel' : 'accounts.source')}</th>
      <th>{t('models.headers.calls')}</th>
      <th>{t('speed.usage')}</th>
      <th>{t('accounts.amount')}</th>
    </tr></thead>
  )
}

function AccountGroup({ row, labels }: { row: AccountUsage; labels: Map<string, string> }) {
  const [open, setOpen] = useState(false)
  const name = accountLabel(row)
  const tools = row.tools.map(tool => labels.get(tool.provider) || providerLabel(tool.provider))
  return (
    <tbody>
      <tr>
        <td>
          <button type="button" className="account-toggle" aria-expanded={open}
            aria-label={t('accounts.expand', { name })} onClick={() => setOpen(previous => !previous)}>
            <Icon name="chevron-right" />
            <strong>{name}</strong>
            <small title={tools.join(' · ')}>{row.calls === 0 && row.costUSD > 0 ? t('accounts.extra') : tools.length > 1 ? t('accounts.count', { count: tools.length }) : tools[0] !== name ? tools[0] : null}</small>
          </button>
        </td>
        <Amounts row={row} />
      </tr>
      {open && row.tools.map((tool, i) => (
        <Fragment key={tool.provider}>
          {(!tool.clients || row.tools.length > 1) && (
            <tr className="account-child">
              <td><span><ProviderLogo provider={tool.provider} size={14} />{tools[i]}</span></td>
              <Amounts row={tool} />
            </tr>
          )}
          {tool.clients?.map(item => (
            <tr className={row.tools.length > 1 ? 'account-client' : 'account-child'} key={item.source}>
              <td>{item.source === 'desktop' ? 'Claude Desktop' : item.source === 'code' ? 'Claude Code' : t('accounts.clientUnknown')}</td>
              <Amounts row={item} />
            </tr>
          ))}
        </Fragment>
      ))}
    </tbody>
  )
}

export function AccountPanel({ rows, providers }: { rows?: AccountUsage[]; providers?: { id: string; label: string }[] }) {
  if (!rows?.length) return null
  const family = rows.some(row => row.id.startsWith('family:'))
  const labels = new Map(providers?.map(p => [p.id, p.label]))
  return (
    <div className="ov-card ov-panel account-panel" role="region" aria-label={t(family ? 'families.heading' : 'accounts.heading')}>
      <div className="ov-panel-head">
        <Icon name="credit-card" /><h3>{t(family ? 'families.heading' : 'accounts.heading')}</h3>
        <span className="r">{t('overview.common.sortedByCost')}</span>
      </div>
      <div className="ov-panel-body">
        <table className="account-ledger">
          <Columns family={family} />
          {rows.map(row => <AccountGroup key={row.id} row={row} labels={labels} />)}
        </table>
      </div>
    </div>
  )
}

export function SessionAccounts({ rows, sliced }: { rows?: SessionAccountUsage[]; sliced: boolean }) {
  if (!rows?.length) return null
  const family = rows.some(row => row.id.startsWith('family:'))
  return (
    <div role="group" aria-label={t(family ? 'families.session' : 'accounts.session')} className="session-accounts">
      <table className="account-ledger">
        <caption>{t(family ? 'families.session' : 'accounts.session')}{sliced && ' · ' + t('accounts.whole')}</caption>
        <Columns family={family} session />
        <tbody>{rows.map(row => <tr key={row.id}><td>{accountLabel(row)}</td><Amounts row={row} /></tr>)}</tbody>
      </table>
    </div>
  )
}
