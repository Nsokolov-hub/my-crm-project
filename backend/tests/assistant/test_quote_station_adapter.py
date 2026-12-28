import io

from openpyxl import Workbook

from app.assistant.quote_station_adapter import explicit_table_items, explicit_workbook_items


def test_explicit_tabular_fields_keep_real_quantities_and_currency():
    text = ('Name\tCat No.\tCAS No.\tPack Size\tQty (pcs)\tUnit Price (INR/pc)\tAmount (INR)\tLead Time\n'
            'Reagent A\t00042\t50-00-0\t500 mg\t3\t₹1,250\t₹3,750\t2-3 weeks\n'
            'Reagent B\tCAS no-532-32-1\t\t25 gm\t2\t₹6,000\t₹12,000\t5 days\n'
            'Total\t\t\t\t\t\t₹15,750\t')
    items = explicit_table_items(text, page=2)
    assert items is not None and len(items) == 2
    assert all(set(item) == {'name', 'article', 'cas', 'manufacturer', 'packaging', 'quantity', 'quantity_basis',
                             'unit_price', 'line_total', 'price_basis', 'currency', 'delivery_days', 'lead_time', 'page'}
               for item in items)
    first, second = items
    assert first['article'] == '00042' and first['cas'] == '50-00-0' and first['manufacturer'] is None
    assert first['quantity'] == '3' and first['unit_price'] == '1250'
    assert first['line_total'] == '3750'
    assert first['quantity_basis'] == first['price_basis'] == 'package'
    assert first['currency'] == 'INR' and first['page'] == 2
    assert first['delivery_days'] == 21 and first['lead_time'] == '2-3 weeks'
    assert second['article'] is None and second['cas'] == '532-32-1'
    assert second['delivery_days'] == 5


def test_mixed_supplier_code_columns_preserve_explicit_identifiers():
    text = ('PRODUCT NAME\tArt / CAS\tMAKE\tPKNG.\tQTY\tUNIT PRICE(INR)\n'
            'Reagent A\tCAS 52-90-4\tSRD\t100Gm\t1\t7500\n'
            'Reagent B\t00F-4311-B0\tTRC\t25 mg\t2\t8000')
    items = explicit_table_items(text)
    assert items is not None
    assert items[0]['cas'] == '52-90-4' and items[0]['article'] is None
    assert items[0]['packaging'] == '100Gm' and items[0]['manufacturer'] == 'SRD'
    assert items[1]['article'] == '00F-4311-B0' and items[1]['cas'] is None
    assert items[1]['manufacturer'] == 'TRC'


def test_absent_currency_basis_and_quantity_are_not_guessed():
    items = explicit_table_items('Name,Article,Pack,Qty,Unit Price,Lead Time\nA,001,50 mg,,"$1,250",Ready Stock')
    assert items is not None
    assert items[0]['currency'] is None and items[0]['quantity'] is None
    assert items[0]['quantity_basis'] is None and items[0]['price_basis'] is None
    assert items[0]['unit_price'] == '1250'
    assert items[0]['delivery_days'] is None and items[0]['lead_time'] == 'Ready Stock'


def test_ambiguous_prices_and_incomplete_rows_defer_to_model():
    assert explicit_table_items('Name\tArticle\tQty\tPrice\nA\tA-001\t2\t100') is None
    assert explicit_table_items('Name\tArticle\tQty\tUnit Price\nA\t2\t100') is None
    assert explicit_table_items('Name\tArticle\tQty\tUnit Price\nA\tA-001\t2\t1 2') is None
    assert explicit_table_items('Name\tArticle\tQty\tUnit Price (CNY)\nA\tA-001\t2\t15 USD') is None
    assert explicit_table_items('Name\tArticle\tQty\tUnit Price (INR)\tTotal\nA\tA-001\t2\t100\t300') is None
    # An unidentified alternative offer must never disappear from a deterministic result.
    assert explicit_table_items('Name\tArticle\tQty\tUnit Price (INR)\nA\tA-001\t1\t100\n\t\t\t3000') is None


def test_actual_supplier_workbook_layout_with_leading_zero_and_refusal():
    book = Workbook()
    sheet = book.active
    sheet.title = 'Request'
    sheet.append(['Requested product', 'CAS', 'Qty'])
    sheet.append(['A', '50-00-0', 3])
    quote = book.create_sheet('Offer')
    quote.append(['Supplier quotation'])
    quote.append([None, 'Sr. no.', 'Cat no.', 'Make', 'Name', 'Pack', 'Unit Price (INR)', 'Lead Time'])
    quote.append([None, 1, 42, 'Manufacturer A', 'A', '500ML', 660, '1-2 WEEKS'])
    quote['C3'].number_format = '00000'
    quote.append([None, 2, 'ABC', 'Manufacturer A', 'B', '100G', 'NO OFFER', None])
    quote.append([None, 'Terms and Conditions:'])
    quote.append([None, '1. Shipping Charges: At the time of confirm PI.'])
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    items = explicit_workbook_items(stream.getvalue())
    assert items is not None and len(items) == 2
    assert items[0]['article'] == '00042' and items[0]['quantity'] is None
    assert items[0]['sheet'] == 'Offer' and items[0]['row'] == 3
    assert items[0]['manufacturer'] == 'Manufacturer A'
    assert items[0]['unit_price'] == '660' and items[0]['currency'] == 'INR'
    assert items[0]['price_basis'] is None
    assert items[1]['unit_price'] is None and items[1]['name'] == 'B'


def test_workbook_with_an_unsupported_additional_quote_delegates_the_whole_document():
    book = Workbook()
    book.active.append(['Name', 'Article', 'Qty', 'Unit Price (INR)'])
    book.active.append(['A', 'A-001', 2, 100])
    extra = book.create_sheet('Extra offer')
    extra.append(['Name', 'Article', 'Qty', 'Unit amount (SAR)'])
    extra.append(['B', 'B-001', 2, 250])
    stream = io.BytesIO()
    book.save(stream)
    book.close()
    assert explicit_workbook_items(stream.getvalue()) is None
