import type { CmsProvision, Executor } from '../context';
import { drupal } from './drupal';
import { joomla } from './joomla';
import { wordpress } from './wordpress';

/** Every CMS a `provision` request may name. */
export const CMS: Record<string, CmsProvision> = { drupal, wordpress, joomla };

/** The executors of every CMS, by task kind. */
export const CMS_TASKS: Record<string, Executor> = {
	...drupal.tasks,
	...wordpress.tasks,
	...joomla.tasks
};
