import React, { useEffect, useMemo, useState } from 'react';
import { Flow, FlowStep, FlowStepState } from '@everest/core';
import { useTranslation } from '../../i18n/useTranslation';
import { useCollectionStore } from '../../store/collection-store';
import { useEnvironmentStore } from '../../store/environment-store';
import { environmentOf, isActive, useFlowStore } from '../../store/flow-store';
import { SFIcon } from '../common/SFIcon';
import { AddStepModal } from './AddStepModal';
import { BaselineBar } from './BaselineBar';
import {
    addStep, enabledNames, indexRequests, moveStep, nextStep, orderedSteps, removeStep, setExtractions, setIgnoredPaths, usedVariables,
} from './flow-utils';
import { FlowStepDetail } from './FlowStepDetail';
import { MethodLabel } from './MethodLabel';
import { ChangedBadge } from './StepChanges';

const BADGE: Record<string, string> = { completed: 'all-passed', error: 'has-failures', cancelled: 'cancelled', running: 'running', paused: 'cancelled' };

export function FlowPanel({ flow }: { flow: Flow }) {
    const { t } = useTranslation();
    const { collections, fetchCollections } = useCollectionStore();
    const { environments, activeEnvironmentId, globalVariables, fetchEnvironments, fetchGlobalVariables } = useEnvironmentStore();
    const { runs, environmentIds, error, closeFlow, editRequest, updateDefinition, runFlow, controlFlow, setEnvironment, acceptBaseline } = useFlowStore();
    const environmentId = environmentOf(flow.id, { environmentIds }, { environments, activeEnvironmentId });

    // Requests are only known to be missing once the collections are loaded
    const [ready, setReady] = useState(false);
    const [adding, setAdding] = useState(false);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [draggedId, setDraggedId] = useState<string | null>(null);
    const [dropIndex, setDropIndex] = useState<number | null>(null);

    useEffect(() => {
        fetchCollections().then(() => setReady(true));
        fetchEnvironments();
        fetchGlobalVariables();
    }, [fetchCollections, fetchEnvironments, fetchGlobalVariables]);

    const run = runs[flow.id];
    const active = isActive(run);
    const comparison = active ? undefined : run?.comparison;
    const comparisonOf = (stepId: string) => comparison?.steps.find(s => s.stepId === stepId);
    const { definition } = flow;
    const steps = useMemo(() => orderedSteps(definition), [definition]);
    const index = useMemo(() => indexRequests(collections), [collections]);
    const requests = useMemo(() => steps.flatMap(s => index.get(s.itemId)?.item.request ?? []), [steps, index]);
    const missing = ready && steps.some(s => !index.has(s.itemId));
    const selected = steps.find(s => s.id === selectedId) ?? steps[0];
    const update = (next: typeof definition) => updateDefinition(flow.id, next);

    const sharedNames = useMemo(() => [
        ...enabledNames(environments.find(e => e.id === environmentId)?.variables),
        ...enabledNames(globalVariables),
    ], [environments, environmentId, globalVariables]);

    /** Names that other sources define. An extraction with the same name hides them. */
    const takenNames = (except?: string) => new Set([
        ...sharedNames,
        ...steps.flatMap(s => enabledNames(index.get(s.itemId)?.collection.variables)),
        ...steps.flatMap(s => s.extract.filter(e => e.id !== except).map(e => e.variable)),
    ]);

    const warningsOf = (step: FlowStep, position: number): string[] => {
        const entry = index.get(step.itemId);
        if (!entry) return [];
        const known = new Set([
            ...sharedNames,
            ...enabledNames(entry.collection.variables),
            ...steps.slice(0, position).flatMap(s => s.extract.map(e => e.variable)),
        ]);
        return [
            ...[...usedVariables(entry.item.request)].filter(name => !known.has(name)).map(name => t('flows.unknownVariable', { name })),
            ...step.extract.filter(e => takenNames(e.id).has(e.variable)).map(e => t('flows.nameTaken', { name: e.variable })),
        ];
    };

    const nameOf = (step: FlowStep) => index.get(step.itemId)?.item.name ?? t('flows.missingRequest');
    const next = run?.state === 'paused' ? nextStep(definition, run.results) : undefined;
    const nextEntry = next && index.get(next.itemId);
    const cannotRun = !ready || missing || steps.length === 0;

    const start = (mode: 'all' | 'step') => {
        setSelectedId(null);
        runFlow(flow.id, mode);
    };

    const drop = (e: React.DragEvent) => {
        e.preventDefault();
        if (draggedId && dropIndex !== null) {
            const from = steps.findIndex(s => s.id === draggedId);
            // Removing the step first shifts every position after it
            const to = dropIndex > from ? dropIndex - 1 : dropIndex;
            if (to !== from) update(moveStep(definition, draggedId, to));
        }
        setDraggedId(null);
        setDropIndex(null);
    };
    const dragOver = (e: React.DragEvent, position: number) => {
        if (!draggedId) return;
        e.preventDefault();
        e.stopPropagation();
        const { top, height } = e.currentTarget.getBoundingClientRect();
        setDropIndex(e.clientY > top + height / 2 ? position + 1 : position);
    };

    return (
        <div className="runner-page">
            <div className="runner-page-header">
                <div className="runner-page-header-left">
                    <button className="runner-back-btn" onClick={closeFlow} aria-label={t('flows.close')} title={t('flows.close')}>
                        <SFIcon name="chevron.left" size={12} />
                    </button>
                    <h2 className="runner-page-title flow-ellipsis">{flow.name}</h2>
                    {run && run.state !== 'idle' && (
                        <span className={`runner-status-badge ${BADGE[run.state]}`} role="status">{t(`flows.runState.${run.state}`)}</span>
                    )}
                </div>
                <div className="flow-controls">
                    {!active && (
                        <>
                            <select className="flow-input" aria-label={t('flows.environment')} value={environmentId ?? ''}
                                onChange={e => setEnvironment(flow.id, e.target.value || null)}>
                                <option value="">{t('flows.noEnvironment')}</option>
                                {environments.map(env => <option key={env.id} value={env.id}>{env.name}</option>)}
                            </select>
                            <button className="flow-btn" disabled={cannotRun} onClick={() => start('step')}>{t('flows.stepByStep')}</button>
                            <button className="flow-btn primary" disabled={cannotRun} onClick={() => start('all')}>
                                <SFIcon name="play.fill" size={10} /> {t('flows.runAll')}
                            </button>
                        </>
                    )}
                    {run?.state === 'paused' && (
                        <>
                            <button className="flow-btn primary flow-next" onClick={() => controlFlow(flow.id, 'next')}
                                title={nextEntry?.item.request.url}>
                                {t('flows.next')}
                                {next && <span className="flow-ellipsis">{nextEntry && `${nextEntry.item.request.method} `}{nameOf(next)}</span>}
                            </button>
                            <button className="flow-btn" onClick={() => controlFlow(flow.id, 'runRest')}>{t('flows.runRest')}</button>
                        </>
                    )}
                    {active && <button className="runner-cancel-btn" onClick={() => controlFlow(flow.id, 'cancel')}>{t('common.cancel')}</button>}
                </div>
            </div>

            {comparison && (
                <BaselineBar comparison={comparison} onAccept={() => acceptBaseline(flow.id)}
                    changedSteps={steps.flatMap((s, i) => (comparisonOf(s.id)?.status === 'changed' ? [`${i + 1}. ${nameOf(s)}`] : []))} />
            )}
            {error && <div className="runner-result-error" role="alert">{error}</div>}
            {missing && <div className="flow-warning error">{t('flows.missingHint')}</div>}

            <div className="flow-panes"><div className="flow-body">
                <div className="flow-steps" onDragOver={e => { if (draggedId) e.preventDefault(); }} onDrop={drop}>
                    {steps.length === 0 && <div className="flow-hint">{t('flows.noSteps')}</div>}
                    <ol className="flow-step-list">
                        {steps.map((step, i) => {
                            const entry = index.get(step.itemId);
                            const state: FlowStepState = run?.results[step.id]?.state ?? 'idle';
                            const warnings = ready ? warningsOf(step, i) : [];
                            const name = nameOf(step);
                            const classes = [
                                'flow-step', `state-${state}`, selected?.id === step.id && 'selected', draggedId === step.id && 'dragging',
                                dropIndex === i && 'drop-before', dropIndex === steps.length && i === steps.length - 1 && 'drop-after',
                                next?.id === step.id && 'is-next',
                            ];
                            return (
                                <li key={step.id} className={classes.filter(Boolean).join(' ')} draggable={!active}
                                    onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', step.id); setDraggedId(step.id); }}
                                    onDragOver={e => dragOver(e, i)}
                                    onDragEnd={() => { setDraggedId(null); setDropIndex(null); }}>
                                    <button className="flow-step-main" aria-current={selected?.id === step.id} onClick={() => setSelectedId(step.id)}>
                                        <span className="flow-step-number">{i + 1}</span>
                                        <span className="flow-step-text">
                                            <span className="flow-step-name">
                                                {entry && <MethodLabel method={entry.item.request.method} />}
                                                <span className={`flow-ellipsis ${ready && !entry ? 'flow-missing' : ''}`}>{ready ? name : t('common.loading')}</span>
                                            </span>
                                            <span className="flow-step-collection flow-ellipsis">{entry?.collection.name}</span>
                                        </span>
                                        <span className="flow-step-states">
                                            <span className={`flow-state ${state}`}>{t(`flows.stepState.${state}`)}</span>
                                            <ChangedBadge comparison={comparisonOf(step.id)} />
                                        </span>
                                    </button>
                                    <span className="flow-step-actions">
                                        {entry && (
                                            <button className="flow-icon-btn" aria-label={t('flows.editRequestOf', { name })} title={t('flows.editRequest')}
                                                onClick={() => editRequest(entry.item)}><SFIcon name="pencil" size={11} /></button>
                                        )}
                                        {!active && (<>
                                            <button className="flow-icon-btn" disabled={i === 0} aria-label={t('flows.moveUp', { name })} title={t('flows.up')}
                                                onClick={() => update(moveStep(definition, step.id, i - 1))}>↑</button>
                                            <button className="flow-icon-btn" disabled={i === steps.length - 1} aria-label={t('flows.moveDown', { name })} title={t('flows.down')}
                                                onClick={() => update(moveStep(definition, step.id, i + 1))}>↓</button>
                                            <button className="flow-icon-btn" aria-label={t('flows.removeStep', { name })} title={t('common.remove')}
                                                onClick={() => update(removeStep(definition, step.id))}><SFIcon name="xmark" size={10} /></button>
                                        </>)}
                                    </span>
                                    {warnings.map(warning => <div key={warning} className="flow-warning">{warning}</div>)}
                                </li>
                            );
                        })}
                    </ol>
                    {!active && <button className="kv-add-btn" onClick={() => setAdding(true)}><SFIcon name="plus" size={11} /> {t('flows.addStep')}</button>}
                </div>

                {selected && (
                    <FlowStepDetail key={selected.id} step={selected} title={`${steps.indexOf(selected) + 1}. ${nameOf(selected)}`}
                        result={run?.results[selected.id]} comparison={comparison} requests={requests} takenNames={takenNames()}
                        onExtractionsChange={extract => update(setExtractions(definition, selected.id, extract))}
                        onIgnoreChange={ignore => update(setIgnoredPaths(definition, selected.id, ignore))} />
                )}
            </div></div>

            {adding && (
                <AddStepModal requests={[...index.values()]} onClose={() => setAdding(false)}
                    onAdd={itemId => {
                        // Read the store, because several steps can be added before the next render
                        const current = useFlowStore.getState().flows.find(f => f.id === flow.id);
                        if (current) update(addStep(current.definition, itemId));
                    }} />
            )}
        </div>
    );
}
