import React from 'react';

export function MethodLabel({ method }: { method: string }) {
    return <span className="flow-method" style={{ color: `var(--method-${method.toLowerCase()})` }}>{method}</span>;
}
