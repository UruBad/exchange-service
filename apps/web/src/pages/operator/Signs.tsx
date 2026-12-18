import type { Tone } from '../../api.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import type { Operation } from './types.js';
import { CONTROL, DELIVERY, deliveryTone, EXECUTION, executionTone } from './words.js';

const Sign = ({ text, tone }: { text: string; tone: Tone | undefined }) =>
  tone ? <StatusBadge text={text} tone={tone} /> : <span>{text}</span>;

type Props = { of: Pick<Operation, 'delivery' | 'execution' | 'control'> };

export const DeliverySign = ({ of: { delivery } }: Props) => (
  <Sign text={DELIVERY[delivery]} tone={deliveryTone[delivery]} />
);
export const ExecutionSign = ({ of: { execution } }: Props) => (
  <Sign text={EXECUTION[execution]} tone={executionTone[execution]} />
);
export const ControlSign = ({ of: { control } }: Props) => (
  <Sign text={CONTROL[control]} tone={control === 'released' ? 'warning' : undefined} />
);
