export const STATUS = {
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED'
};

/**
 * Legal transitions and who may make them.
 * PLACED -> ACCEPTED also requires payment_status = PAID (enforced in the route).
 */
export const TRANSITIONS = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin']
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['restaurant', 'admin']
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['admin']
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin']
  },
  DELIVERED: {},
  CANCELLED: {}
};

export function canTransition(from, to, role) {
  const allowed = TRANSITIONS[from]?.[to];
  if (!allowed) return { ok: false, code: 'ILLEGAL_TRANSITION', message: `Cannot move from ${from} to ${to}` };
  if (!allowed.includes(role)) {
    return { ok: false, code: 'FORBIDDEN_TRANSITION', message: `Role ${role} cannot move ${from} to ${to}` };
  }
  return { ok: true };
}

export const isTerminal = (s) => s === STATUS.DELIVERED || s === STATUS.CANCELLED;
