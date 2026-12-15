import React from 'react';
import { FlowComparison, FlowStep, FlowStepComparison, ResponseChange, ResponseChangeLevel } from '@everest/core';
import { useTranslation } from '../../i18n/useTranslation';
import { SFIcon } from '../common/SFIcon';
import { describeComparison, formatChangePath } from './flow-utils';

type Ignored = NonNullable<FlowStep['ignore']>;

interface StepChangesProps {
    step: FlowStep;
    comparison?: FlowComparison;
    onIgnoreChange: (ignore: Ignored) => void;
}

/** Differences between a step and its baseline. All values come from stored, redacted runs. */
export function StepChanges({ step, comparison, onIgnoreChange }: StepChangesProps) {
    const { t } = useTranslation();
    const result = comparison?.steps.find(s => s.stepId === step.id);
    const ignore = step.ignore ?? [];
    const pathName = (path: ResponseChange['path']) => formatChangePath(path) || t('flows.changes.wholeBody');

    const status = (): string => {
        if (!comparison) return t('flows.changes.notRun');
        if (!result) return t(...describeComparison(comparison));
        if (result.status === 'new') return t('flows.changes.new');
        if (result.status === 'not-compared') return t(`flows.changes.reason.${result.reason}`);
        return result.changes.length === 0 ? t('flows.changes.none') : '';
    };
    const hint = status();

    const section = (level: ResponseChangeLevel) => {
        const changes = result?.changes.filter(c => c.level === level) ?? [];
        if (changes.length === 0) return null;
        const title = t(`flows.changes.${level}`, { count: changes.length });
        const rows = (
            <ul className="flow-change-list">
                {changes.map((change, i) => (
                    <ChangeRow key={i} change={change} path={pathName(change.path)}
                        onIgnore={level === 'expected' ? undefined : () => onIgnoreChange([...ignore, change.path])} />
                ))}
            </ul>
        );
        return level === 'expected'
            ? <details className="flow-changes-expected"><summary>{title}</summary>{rows}</details>
            : <section className={`flow-changes-${level}`}><h4 className="flow-section-title">{title}</h4>{rows}</section>;
    };

    return (
        <>
            {hint && <div className="flow-hint">{hint}</div>}
            {section('structure')}
            {section('value')}
            {section('expected')}
            {!!result?.omitted && <div className="flow-hint">{t('flows.changes.omitted', { count: result.omitted })}</div>}
            {ignore.length > 0 && (
                <section>
                    <h4 className="flow-section-title">{t('flows.changes.ignored')}</h4>
                    {!!result?.ignored && <div className="flow-hint">{t('flows.changes.ignoredCount', { count: result.ignored })}</div>}
                    <ul className="flow-change-list">
                        {ignore.map(path => (
                            <li key={JSON.stringify(path)} className="flow-change-head">
                                <code className="flow-change-path">{pathName(path)}</code>
                                <button className="flow-btn small" aria-label={t('flows.changes.removeIgnored', { path: pathName(path) })}
                                    onClick={() => onIgnoreChange(ignore.filter(p => p !== path))}>{t('common.remove')}</button>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </>
    );
}

function ChangeRow({ change, path, onIgnore }: { change: ResponseChange; path: string; onIgnore?: () => void }) {
    const { t } = useTranslation();
    // Status and content type are not part of the body, so they have no path to ignore
    const inBody = change.kind !== 'status' && change.kind !== 'content-type';
    const value = (label: string, text?: string) => text !== undefined && (
        <div className="flow-header-row"><span>{label}</span><span>{text || t('flows.changes.empty')}</span></div>
    );
    return (
        <li className="flow-change">
            <div className="flow-change-head">
                <span className="flow-change-kind">{t(`flows.changes.kind.${change.kind}`)}</span>
                {inBody && <code className="flow-change-path">{path}</code>}
                {inBody && onIgnore && (
                    <button className="flow-btn small" aria-label={t('flows.changes.ignorePath', { path })} onClick={onIgnore}>{t('flows.changes.ignore')}</button>
                )}
            </div>
            {value(t('flows.changes.before'), change.before)}
            {value(t('flows.changes.after'), change.after)}
        </li>
    );
}

/** Marks a step whose response structure differs from the baseline. */
export function ChangedBadge({ comparison }: { comparison?: FlowStepComparison }) {
    const { t } = useTranslation();
    if (comparison?.status !== 'changed') return null;
    return (
        <span className="flow-changed" title={t('flows.changes.badgeHint')}>
            <SFIcon name="exclamationmark.triangle.fill" size={10} /> {t('flows.changes.badge')}
        </span>
    );
}
