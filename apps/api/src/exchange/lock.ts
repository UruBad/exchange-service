/** The three independent signs of an operation (spec section 4). */
export type Delivery = 'pending' | 'retry_wait' | 'accepted' | 'rejected' | 'needs_help';
export type Execution = 'unconfirmed' | 'running' | 'succeeded' | 'failed';
export type Control = 'active' | 'released';
