/**
 * ETL: reads the provided Marico_Synthetic_Data.xlsx workbook once and rebuilds
 * data/marico.db from scratch. Idempotent (DROP + CREATE), so re-running this
 * script is also the demo "reset to clean state" mechanism.
 *
 * This is the ONLY place in the codebase that imports `xlsx` or touches the
 * workbook directly — the running app only ever reads marico.db.
 */
import XLSX from "xlsx";
import { config } from "../src/config.js";
import { getDb, closeDb, SCHEMA_SQL } from "../src/db.js";

function sheetRows(wb, name) {
  const sheet = wb.Sheets[name];
  if (!sheet) throw new Error(`Sheet not found: ${name}`);
  return XLSX.utils.sheet_to_json(sheet, { raw: true, defval: null });
}

function str(v) {
  return v === null || v === undefined ? "" : String(v).trim();
}

function num(v) {
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`Expected a number, got: ${JSON.stringify(v)}`);
  return n;
}

/** Excel serial dates come through as numbers when raw:true; everything else is already an ISO-ish string. */
function isoDate(v) {
  if (typeof v === "number") {
    const parsed = XLSX.SSF.parse_date_code(v);
    const mm = String(parsed.m).padStart(2, "0");
    const dd = String(parsed.d).padStart(2, "0");
    return `${parsed.y}-${mm}-${dd}`;
  }
  return str(v);
}

function yesNoToBool(v) {
  return str(v).toLowerCase() === "yes" ? 1 : 0;
}

function main() {
  console.log(`Reading workbook: ${config.xlsxPath}`);
  const wb = XLSX.readFile(config.xlsxPath, { cellDates: false });

  const db = getDb();
  db.exec(SCHEMA_SQL);

  // --- Retailer_Master ---
  const retailers = sheetRows(wb, "Retailer_Master");
  const insRetailer = db.prepare(`
    INSERT INTO retailers
      (retailer_id, name, city, state, preferred_language, outlet_type, segment,
       distributor_id, contact_id, estimated_monthly_sales_inr)
    VALUES (@retailer_id, @name, @city, @state, @preferred_language, @outlet_type, @segment,
            @distributor_id, @contact_id, @estimated_monthly_sales_inr)
  `);
  const insertRetailers = db.transaction((rows) => {
    for (const r of rows) {
      insRetailer.run({
        retailer_id: str(r.Retailer_ID),
        name: str(r.Retailer_Name),
        city: str(r.City),
        state: str(r.State),
        preferred_language: str(r.Preferred_Language),
        outlet_type: str(r.Outlet_Type),
        segment: str(r.Retailer_Segment),
        distributor_id: str(r.Distributor_ID),
        contact_id: str(r.Synthetic_Contact_ID),
        estimated_monthly_sales_inr: num(r.Estimated_Monthly_Sales_INR),
      });
    }
  });
  insertRetailers(retailers);
  console.log(`retailers: ${retailers.length}`);

  // --- Product_Master ---
  const products = sheetRows(wb, "Product_Master");
  const insProduct = db.prepare(`
    INSERT INTO products
      (sku_id, brand, product_name, pack_size, category, mrp_inr,
       distributor_billing_price_inr, selling_unit, moq_units)
    VALUES (@sku_id, @brand, @product_name, @pack_size, @category, @mrp_inr,
            @distributor_billing_price_inr, @selling_unit, @moq_units)
  `);
  const insertProducts = db.transaction((rows) => {
    for (const r of rows) {
      insProduct.run({
        sku_id: str(r.SKU_ID),
        brand: str(r.Brand),
        product_name: str(r.Product_Name),
        pack_size: str(r.Pack_Size),
        category: str(r.Category),
        mrp_inr: num(r.MRP_INR),
        distributor_billing_price_inr: num(r.Distributor_Billing_Price_INR),
        selling_unit: str(r.Selling_Unit),
        moq_units: num(r.MOQ_Units),
      });
    }
  });
  insertProducts(products);
  console.log(`products: ${products.length}`);

  // --- Purchase_History ---
  const purchases = sheetRows(wb, "Purchase_History");
  const insPurchase = db.prepare(`
    INSERT INTO purchase_history
      (transaction_id, retailer_id, sku_id, order_date, last_order_quantity_units,
       previous_order_quantity_units, average_monthly_quantity_units, days_since_last_order)
    VALUES (@transaction_id, @retailer_id, @sku_id, @order_date, @last_order_quantity_units,
            @previous_order_quantity_units, @average_monthly_quantity_units, @days_since_last_order)
  `);
  const insertPurchases = db.transaction((rows) => {
    for (const r of rows) {
      insPurchase.run({
        transaction_id: str(r.Transaction_ID),
        retailer_id: str(r.Retailer_ID),
        sku_id: str(r.SKU_ID),
        order_date: isoDate(r.Order_Date),
        last_order_quantity_units: num(r.Last_Order_Quantity_Units),
        previous_order_quantity_units: num(r.Previous_Order_Quantity_Units),
        average_monthly_quantity_units: num(r.Average_Monthly_Quantity_Units),
        days_since_last_order: num(r.Days_Since_Last_Order),
      });
    }
  });
  insertPurchases(purchases);
  console.log(`purchase_history: ${purchases.length}`);

  // --- Distributor_Inventory ---
  const inventory = sheetRows(wb, "Distributor_Inventory");
  const insInventory = db.prepare(`
    INSERT INTO distributor_inventory
      (distributor_id, sku_id, available_stock_units, stock_status, last_updated)
    VALUES (@distributor_id, @sku_id, @available_stock_units, @stock_status, @last_updated)
  `);
  const insertInventory = db.transaction((rows) => {
    for (const r of rows) {
      insInventory.run({
        distributor_id: str(r.Distributor_ID),
        sku_id: str(r.SKU_ID),
        available_stock_units: num(r.Available_Stock_Units),
        stock_status: str(r.Stock_Status),
        last_updated: isoDate(r.Last_Updated),
      });
    }
  });
  insertInventory(inventory);
  console.log(`distributor_inventory: ${inventory.length}`);

  // --- Retailer_Preferences ---
  const preferences = sheetRows(wb, "Retailer_Preferences");
  const insPref = db.prepare(`
    INSERT INTO retailer_preferences
      (retailer_id, preferred_calling_window, preferred_language, preferred_brands,
       purchase_frequency_days, typical_order_value_inr, cross_sell_opportunity, do_not_call_flag)
    VALUES (@retailer_id, @preferred_calling_window, @preferred_language, @preferred_brands,
            @purchase_frequency_days, @typical_order_value_inr, @cross_sell_opportunity, @do_not_call_flag)
  `);
  const insBrand = db.prepare(`INSERT INTO retailer_preferred_brands (retailer_id, brand) VALUES (?, ?)`);
  const insertPreferences = db.transaction((rows) => {
    for (const r of rows) {
      const retailerId = str(r.Retailer_ID);
      const brandsRaw = str(r.Preferred_Brands);
      insPref.run({
        retailer_id: retailerId,
        preferred_calling_window: str(r.Preferred_Calling_Window),
        preferred_language: str(r.Preferred_Language),
        preferred_brands: brandsRaw,
        purchase_frequency_days: num(r.Purchase_Frequency_Days),
        typical_order_value_inr: num(r.Typical_Order_Value_INR),
        cross_sell_opportunity: str(r.Cross_Sell_Opportunity),
        do_not_call_flag: yesNoToBool(r.Do_Not_Call_Flag),
      });
      for (const brand of brandsRaw.split(",")) {
        const trimmed = brand.trim();
        if (trimmed) insBrand.run(retailerId, trimmed);
      }
    }
  });
  insertPreferences(preferences);
  console.log(`retailer_preferences: ${preferences.length}`);

  // --- Call_Scenarios ---
  const scenarios = sheetRows(wb, "Call_Scenarios");
  const insScenario = db.prepare(`
    INSERT INTO call_scenarios
      (scenario_id, scenario_name, retailer_statement_or_setup, expected_agent_behaviour, pass_criteria)
    VALUES (@scenario_id, @scenario_name, @setup, @behaviour, @pass_criteria)
  `);
  const insertScenarios = db.transaction((rows) => {
    for (const r of rows) {
      insScenario.run({
        scenario_id: str(r.Scenario_ID),
        scenario_name: str(r.Scenario_Name),
        setup: str(r.Retailer_Statement_or_Setup),
        behaviour: str(r.Expected_Agent_Behaviour),
        pass_criteria: str(r.Pass_Criteria),
      });
    }
  });
  insertScenarios(scenarios);
  console.log(`call_scenarios: ${scenarios.length}`);

  closeDb();
  console.log("Seed complete.");
}

main();
