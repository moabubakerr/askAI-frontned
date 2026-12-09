import { housesAsked, replyDir, type House, type SourceAnswer } from '../api/types';
import { ProseText } from '../i18n/ProseText';
import { useI18n } from '../i18n/useI18n';
import { useConversation, type Turn } from '../state/useConversation';
import { Feedback } from './Feedback';
import { KapTrace } from './KapTrace';
import { Loader } from './Loader';
import styles from './SourcePanels.module.css';

/**
 * Two houses answering the same question.
 *
 * They are rendered one above the other and never merged. The response does
 * carry a pre-joined `answer` string, and it is deliberately unused: splitting
 * it back apart would be reassembling what the API took care to separate, and
 * the reader needs to see who said what. Expect the two to disagree — that is
 * the point of asking both.
 *
 * Each panel fills in when its own house answers, so SCAI is read while
 * Oxford is still working. A house still working holds its place, so nothing
 * moves when it lands.
 */
export function SourcePanels({ turn, scaiCaption }: { turn: Turn; scaiCaption?: string }) {
  const loading = turn.status === 'loading';
  // A house the workflow left out on purpose (Oxford for a greeting) has no panel at all.
  const slots = housesAsked(turn.source)
    .map((house) => ({ house, panel: turn.ask?.[house] ?? null }))
    .filter((slot) => (slot.panel !== null && !slot.panel.skipped) || (slot.panel === null && loading));

  return (
    <div className={slots.length > 1 ? `${styles.panels} ${styles.pair}` : styles.panels}>
      {slots.map(({ house, panel }) =>
        panel ? (
          <SourcePanel key={house} turn={turn} panel={panel} />
        ) : (
          <PendingPanel
            key={house}
            turn={turn}
            house={house}
            caption={house === 'scai' ? scaiCaption : undefined}
          />
        ),
      )}
    </div>
  );
}

/**
 * A house that has not answered yet. Not an `article`: there is no answer in
 * it to read.
 */
function PendingPanel({ turn, house, caption }: { turn: Turn; house: House; caption?: string }) {
  const { t } = useI18n();
  const name = t(`source.${house}`);
  // SCAI releases its text as it goes, the same as on `/chat`. Provisional:
  // the panel replaces it wholesale.
  const draft = house === 'scai' ? turn.streamedText : '';

  return (
    <div className={styles.panel} data-source={house} data-pending="true" aria-busy="true">
      <header className={styles.head}>
        <span className={styles.name}>{name}</span>
      </header>

      {draft ? (
        <div className={styles.prose} dir={replyDir(draft)}>
          <ProseText text={draft} />
        </div>
      ) : null}

      <Loader label={t('panel.waiting', { source: name })} caption={caption} />
    </div>
  );
}

function SourcePanel({ turn, panel }: { turn: Turn; panel: SourceAnswer }) {
  const { t, tOpen } = useI18n();
  const { lens } = useConversation();

  // Which house answered is carried by the panel's name and stripe.
  const name = tOpen(`source.${panel.source}`, panel.source);

  return (
    <article className={styles.panel} data-source={panel.source} data-ok={panel.ok ? 'true' : 'false'}>
      <header className={styles.head}>
        <span className={styles.name}>{name}</span>
      </header>

      {panel.ok ? (
        // Passed through byte for byte, including figures that look wrong:
        // nothing is filtered or corrected here.
        <div className={styles.prose} dir={replyDir(panel.answer)}>
          <ProseText text={panel.answer} />
        </div>
      ) : (
        // One half failing is never a reason to discard the other.
        <p className={styles.error}>{panel.error ?? t('panel.failed', { source: name })}</p>
      )}

      {panel.tools_used && panel.tools_used.length > 0 && lens === 'explore' ? (
        <p className={styles.tools}>{t('panel.tools', { tools: panel.tools_used.join(', ') })}</p>
      ) : null}

      {/* Which KAP run produced this half (internal, VITE_SHOW_KAP_TRACE): both halves of a
          combined answer come from the one run, so each panel links to it. */}
      {panel.ok ? <KapTrace kap={panel.facts_payload?.kap} /> : null}

      {/* Only SCAI's half is rated, on its own id. Oxford's answer is not
          ours to rate. */}
      {panel.ok && panel.message_id && panel.source !== 'oxford' ? (
        <Feedback turn={turn} messageId={panel.message_id} />
      ) : null}
    </article>
  );
}
