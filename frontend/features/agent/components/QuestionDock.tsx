import { useId, useState } from 'react';
import type { AgentQuestion, QuestionResolution } from '../runtime/types';

/** Channel 1 uses the zero-based prompt index, not the outer request ID, for each answer. */
export function QuestionDock({ question, busy, onResolve, labels, className }: {
  question: AgentQuestion;
  busy: boolean;
  onResolve: (resolution: QuestionResolution) => void;
  labels: { custom: string; skip: string; answer: string };
  className?: string;
}) {
  const group = useId();
  const [values, setValues] = useState(() => question.questions.map(() => ({ choices: [] as number[], custom: '' })));
  const answers = question.questions.map((prompt, i) => ({
    questionId: String(i),
    answers: [...values[i]!.choices.map(index => prompt.options[index]?.label), values[i]!.custom.trim()].filter(Boolean),
  }));
  const complete = answers.every(entry => entry.answers.length > 0);
  return (
    <form className={className} onSubmit={event => {
      event.preventDefault();
      if (complete && !busy) onResolve({ answers, rejected: false });
    }}>
      {question.questions.map((prompt, i) => (
        <fieldset className="ade-host-question" key={i} disabled={busy}>
          <legend className="ade-approval-title">{prompt.question || prompt.header}</legend>
          {prompt.options.map((option, index) => (
            <label key={index}>
              <input type={prompt.multiple ? 'checkbox' : 'radio'} name={`${group}-${i}`}
                checked={values[i]!.choices.includes(index)} onChange={event => {
                  const checked = event.target.checked;
                  setValues(prev => prev.map((value, j) => {
                    if (j !== i) return value;
                    if (!prompt.multiple) return { choices: [index], custom: '' };
                    const choices = checked ? [...value.choices, index] : value.choices.filter(n => n !== index);
                    return { ...value, choices };
                  }));
                }} />
              {option.label} {option.description && <span className="ade-approval-sub">{option.description}</span>}
            </label>
          ))}
          {(prompt.custom || !prompt.options.length) && (
            <input type="text" aria-label={prompt.header || prompt.question} placeholder={labels.custom}
              value={values[i]!.custom} onChange={event => {
                const custom = event.target.value;
                setValues(prev => prev.map((value, j) => j !== i ? value : { choices: prompt.multiple ? value.choices : [], custom }));
              }} />
          )}
        </fieldset>
      ))}
      <div className="ade-approval-actions">
        <button className="ade-btn ade-btn-quiet" type="button" disabled={busy}
          onClick={() => onResolve({ answers: [], rejected: true })}>{labels.skip}</button>
        <button className="ade-btn ade-btn-primary" type="submit" disabled={!complete || busy}>{labels.answer}</button>
      </div>
    </form>
  );
}
