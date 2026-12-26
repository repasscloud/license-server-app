# Catalogue files

`custodia.csv` is ready for **Admin > Offers > Import CSV**. It holds the approved Custodia editions and prices and a free 14-day trial for 5 users. Every offer is imported as an unpublished draft.

[The Custodia launch guide](../runbooks/custodia-launch.md) has the exact commands. In short, before the paid editions can go on sale:

1. Check the calculated prices below.
2. Publish a P-256 signing key, record that Custodia 1.0.0 trusts it, and make it eligible.
3. Activate the product, its major version and each offer.

## Prices

AUD prices are approved and exclude 10% GST. The other currencies are **calculated and need the owner's approval**: AUD times the ratio in CurseDelete 2 Enterprise's prices (A$299 is US$199), rounded to the nearest price ending in 9. Yen follows CurseDelete at 100 per dollar. They don't follow exchange rates, and no tax is added.

| Edition | AUD | USD | EUR | GBP | CAD | NZD | SGD | HKD | JPY | CNY | CHF |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Small Business | A$999 | 669 | 599 | 529 | 899 | 1,099 | 869 | 5,179 | 99,900 | 4,679 | 569 |
| Business | A$2,499 | 1,659 | 1,499 | 1,329 | 2,249 | 2,749 | 2,169 | 12,949 | 249,900 | 11,689 | 1,409 |
| Professional | A$4,999 | 3,329 | 2,989 | 2,659 | 4,499 | 5,499 | 4,329 | 25,899 | 499,900 | 23,389 | 2,829 |
| Enterprise | A$9,999 | 6,659 | 5,989 | 5,319 | 8,999 | 10,999 | 8,659 | 51,799 | 999,900 | 46,789 | 5,649 |

To change one, edit its `_ls:price:` column (minor units: 99900 is 999.00; yen are whole) and import again.

There is no Standalone offer: Custodia's own documentation says not to sell it until its licensing is built.

Columns for server licences: `_ls:concurrent_users` (a number or `unlimited`), `_ls:edition_activation_model` = `concurrent_users`, `_ls:major_install_instructions` and `_ls:major_licence_file_name`.
