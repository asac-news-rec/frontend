import {unitRandom} from './nemotron-personas.mjs';
import {chooseTopics} from './logging-load/persona-topics.mjs';
export {TOPIC_POLICY} from './logging-load/persona-topics.mjs';
export function chooseByTopics(context,seed='42'){return chooseTopics(context,seed,unitRandom);}
