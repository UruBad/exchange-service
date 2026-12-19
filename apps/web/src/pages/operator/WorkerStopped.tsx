import { Notice } from '../../components/Notice.js';
import { formatMoment } from '../../format.js';

/** The server has noticed work that nobody does. An operator cannot repair it, only report it. */
export function WorkerStopped({ since }: { since: string | null }) {
  if (!since) return null;
  return (
    <Notice tone="warning" alert>
      <strong>Фоновый процесс, похоже, остановлен</strong>
      <p>
        Он не отправляет задания и не запускает сверку с {formatMoment(since)}. Принятые задания не
        потеряны: они ждут и уйдут сами, когда процесс заработает.
      </p>
      <p>
        Сообщите администратору, что фоновый процесс нужно запустить. Создавать задания заново не
        надо. Предупреждение исчезнет само.
      </p>
    </Notice>
  );
}
