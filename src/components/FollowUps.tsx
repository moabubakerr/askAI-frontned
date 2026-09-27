import { replyDir } from '../api/types';
import { useI18n } from '../i18n/useI18n';
import styles from './FollowUps.module.css';

/**
 * Up to three questions to ask next.
 *
 * The list is often empty on purpose — after a greeting, a refusal, a
 * clarifying question, or an answer that closes the subject — and an empty
 * list renders nothing at all rather than an empty box.
 *
 * A question is sent exactly as it was written: it is the service's own
 * wording, in the answer's language, and rewriting it would break the match.
 */
export function FollowUps({
  questions,
  onAsk,
}: {
  questions: string[];
  onAsk: (question: string) => void;
}) {
  const { t } = useI18n();
  if (questions.length === 0) return null;

  return (
    <nav className={styles.wrap} aria-label={t('followups.title')}>
      <p className={styles.title}>{t('followups.title')}</p>
      <ul className={styles.list}>
        {questions.map((question) => (
          <li key={question}>
            <button
              type="button"
              className={styles.chip}
              dir={replyDir(question)}
              onClick={() => onAsk(question)}
            >
              {question}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}
