# Catalogue files

`custodia.csv` is ready for **Admin > Offers > Import CSV**. It holds the approved Custodia editions and AUD prices (before 10% GST) and a free 14-day trial for 5 users. Every offer is imported as an unpublished draft.

[The Custodia launch guide](../runbooks/custodia-launch.md) has the exact commands. In short, before the paid editions can go on sale:

1. Fill in the 10 blank `_ls:price:` columns (minor units: 99900 is 999.00; JPY is whole yen) and import again.
2. Publish a P-256 signing key, record that Custodia 1.0.0 trusts it, and make it eligible.
3. Activate the product, its major version and each offer.

There is no Standalone offer: Custodia's own documentation says not to sell it until its licensing is built.

Columns for server licences: `_ls:concurrent_users` (a number or `unlimited`), `_ls:edition_activation_model` = `concurrent_users`, `_ls:major_install_instructions` and `_ls:major_licence_file_name`.
