import { ExternalLink } from 'lucide-react';
import { showKapTrace, type KapRun } from '../api/types';
import { useI18n } from '../i18n/useI18n';
import styles from './KapTrace.module.css';

/** "askai_data_agent" → "data": the KAP agent's name without the project's prefix and suffix. */
export function agentLabel(name: string): string {
  return name.replace(/^askai_/, '').replace(/_+$/, '').replace(/_agent$/, '').replace(/_/g, ' ');
}

/**
 * Which KAP run produced this answer: the agents that wrote it, whether its
 * figures were checked, and a link to the run in the KAP console, where every
 * step and tool call is traced.
 *
 * Internal. Shown only when the build sets VITE_SHOW_KAP_TRACE=true, and only
 * on answers the KAP platform produced.
 */
export function KapTrace({ kap }: { kap: KapRun | undefined }) {
  const { t } = useI18n();
  if (!kap || !showKapTrace()) return null;
  // Every agent of the run when the service says (the data agent fetched what the composer wrote
  // up); only the writers otherwise.
  const agents = (kap.agents?.length ? kap.agents : kap.answered_by ?? []).filter(Boolean);

  return (
    <p className={styles.trace} data-testid="kap-trace">
      <span className={styles.label}>{t('kap.answeredBy')}</span>
      {agents.length > 0 ? (
        <span className={styles.agents}>
          {agents.map((agent) => (
            <span key={agent} className={styles.agent} title={agent}>
              {agentLabel(agent)}
            </span>
          ))}
        </span>
      ) : null}
      {kap.verified === true ? <span className={styles.check}>{t('kap.verified')}</span> : null}
      {kap.verified === false ? <span className={styles.check}>{t('kap.notVerified')}</span> : null}
      {kap.trace_url ? (
        <a className={styles.link} href={kap.trace_url} target="_blank" rel="noreferrer noopener">
          {t('kap.open')}
          <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
        </a>
      ) : kap.run_id ? (
        <span className={styles.run}>{kap.run_id}</span>
      ) : null}
    </p>
  );
}
