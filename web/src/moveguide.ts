// The Hebrew guide to moving to a new Mac (docs/MOVE-MAC-HE.md), built into the page as text: loaded only when the
// owner opens it, and readable on a Mac that has no other copy of the documents.
import text from '../../docs/MOVE-MAC-HE.md?raw';
import { guideText } from './moveguidetext.ts';

const guide = guideText(text);

export default guide;
