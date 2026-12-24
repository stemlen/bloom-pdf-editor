/**
 * AcroForm engine — field types, appearance synthesis, flattening, detection.
 */

export {
  buildAppearanceStream,
  appearanceToPageContent,
  parseWidgetRect,
  flattenField,
  flattenWidgets,
} from './flatten-field';

export {
  parseAcroFormCatalog,
  detectFormFieldsOnPage,
  listAllFormWidgets,
  hitTestFormField,
} from './detect-fields';

export {
  setFormFieldValue,
  flattenFormFieldsOnPage,
  removeWidgetAnnots,
} from './apply-field';

export {
  setButtonFieldValue,
  setChoiceFieldValue,
  regenerateNeedAppearances,
  runCalculationOrder,
} from './widget-appearances';

export {
  setComplexTextRasterizer,
  isWinAnsiEncodable,
  rasterLineImage,
} from './text-appearance';
export type { RasterTextLine, ComplexTextRasterizer } from './text-appearance';

export {
  createFormFields, updateFormField, setFieldRect, deleteFormFields, duplicateFormFields, readFieldSettings, defaultSettings,
  setTabOrder, sortTabOrder, readsBefore, kindOf, cleanFieldName, DEFAULT_SIZES,
} from './build-fields';
export type { FieldKind, FieldSettings, NewField, ButtonAction } from './build-fields';
export { recalculateForm, clearForm, readFormData, applyFormData, parseFormFile, toXfdf, toCsv, fromXfdf, fromCsv } from './form-data';
export { DATE_PATTERNS, displayValue, fitsFormat, formatDate, parseDate, parseNumber } from './field-format';
export type { FieldFormat, FieldCalculation, CalculationKind, SeparatorStyle } from './field-format';
export type { CheckMark } from './button-appearance';
export { findFormFields } from './find-fields';

export type {
  AcroFormFieldType,
  ButtonStyle,
  AcroFormWidget,
  AcroFormCatalog,
  AcroFormField,
  AppearanceVariant,
  AppearanceStream,
  FlattenFieldResult,
  FlattenFieldOptions,
} from './types';

export { DEFAULT_FLATTEN_OPTIONS } from './types';
