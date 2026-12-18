---
api: '2'
core: 7.x
projects:
  field_group:
    version: '1.6'
  field_group_table:
    version: '1.6'
    patch:
      1: patches/field_group_table_accessibilty.patch
      2887897: https://www.drupal.org/files/issues/added_missing_isset_calls-2887897-2.patch
      3016830: https://www.drupal.org/files/issues/2018-11-28/undefined-index-classes-3016830-0.patch
