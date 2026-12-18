import { PageTitle } from '../../components/PageTitle.js';
import { TaskForm } from './TaskForm.js';

const EMPTY = { title: '', object_code: '', instructions: '' };

export function NewTask() {
  return (
    <>
      <PageTitle>Новое задание</PageTitle>
      <TaskForm slot="new" initial={EMPTY} />
    </>
  );
}
