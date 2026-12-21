import { SearchService } from "./SearchService.js";
import { ProductCardService } from "./ProductCardService.js";
import { MercedesFamilyOfferService } from "./MercedesFamilyOfferService.js";
import { PublicSearchPresenterService } from "./PublicSearchPresenterService.js";
import { ArticleNumberRepository } from "../repositories/ArticleNumberRepository.js";
import { CustomerPricingService } from "./CustomerPricingService.js";
import { readSpecialOrderPublicOffer, txtPublicSearchEnabled } from "./SpecialOrderPublicSearchService.js";
import { findPreviousArticleProducts, buildPreviousArticleCards, availablePreviousArticleCards } from "./PreviousArticleNumberService.js";
import { applyEquivalentArticleWarehousePriorities, missingEquivalentArticles } from "./EquivalentArticleWarehouseService.js";

async function safeSpecialOrderLookup(lookup, args) {
  // Optional fallback failure must not break the normal catalog search.
  try {
    return await lookup(args);
  } catch (error) {
    console.error("Mercedes TXT public lookup unavailable:", error?.message);
    return null;
  }
}

// SINGLE SOURCE OF TRUTH for website article search and both MAKAtron modes.
// The site and the internal Telegram bridge call this same function.
// Product/offer eligibility and Mercedes-family rules stay in existing site services.
export async function readWebsiteArticleSearch({
  article, requestedLocale="uk", userId=null,
  includeSourceDetails=false, availabilityContext=null,
  storefrontSearch=false,
}, deps={}) {
  const search=deps.search || (value=>SearchService.searchByArticle(value));
  const pricing=deps.pricing || (id=>CustomerPricingService.getContext(id));
  const buildCard=deps.buildCard || ((...args)=>ProductCardService.build(...args));
  const buildFamily=deps.buildFamily || (args=>MercedesFamilyOfferService.build(args));
  const findSource=deps.findSource || (args=>ArticleNumberRepository.findSearchProductByBrandAndArticle(args));
  const present=deps.present || (args=>PublicSearchPresenterService.present(args));
  const specialOrder=deps.specialOrder || readSpecialOrderPublicOffer;
  const specialOrderEnabled=deps.specialOrderEnabled ?? txtPublicSearchEnabled();
  let searchResult=(await search(article)) || { found:false };
  const findPrevious=deps.findPrevious || findPreviousArticleProducts;
  const buildPrevious=deps.buildPrevious || buildPreviousArticleCards;
  const previousProducts=await findPrevious({article,searchResult});
  if(searchResult.numberResolution==="PREFIX" && previousProducts.some(product=>
    Number(product.id)===Number(searchResult.exactProduct?.id))) {
    // A prefix suggestion that is explicitly a previous number must not be
    // passed off as the requested new product or auto-selected in Telegram.
    searchResult={...searchResult,found:false,exactProduct:null,family:[]};
  }
  const missingResponse=async (existingPricingContext=null) => {
    if (specialOrderEnabled) {
      let pricingContext=existingPricingContext;
      if (!pricingContext) {
        try { pricingContext=await pricing(userId); }
        catch { pricingContext=null; }
      }
      const fallback=pricingContext
        ?await safeSpecialOrderLookup(specialOrder,{
          article,pricingContext,requestedLocale,enabled:true,
        })
        :null;
      if (fallback) {
        // The site and Telegram return identical, non-checkout TXT metadata.
        // Frontends must render response.specialOrder explicitly; never fake a
        // products/product_offers ID or stock quantity to re-use checkout UI.
        const locale=["uk","ru","en"].includes(requestedLocale)
          ?requestedLocale:"uk";
        const resolved={...searchResult,query:article,found:true,
          normalized:fallback.articleNormalized,rule:"SPECIAL_ORDER",family:[],
          exactProduct:null};
        const publicResult={locale,family:[],productCard:null,
          replacementSourceCard:null};
        return {found:true,searchResult:resolved,productCard:null,
          familyCards:[],publicResult,response:{success:true,locale,
            query:article,normalized:fallback.articleNormalized,
            searchedArticle:fallback.article,rule:"SPECIAL_ORDER",parsed:null,
            family:[],productCard:null,replacement:null,specialOrder:fallback}};
      }
    }
    return {
      found:false,searchResult,
      response:{success:false,query:article,normalized:searchResult?.normalized||"",
        message:"Товар не знайдено"},
    };
  };
  if(!searchResult.found && !previousProducts.length) return missingResponse();
  const pricingContext=await pricing(userId);
  const productCard=searchResult.exactProduct
    ?await buildCard(searchResult.exactProduct,pricingContext,availabilityContext):null;
  const replacementLinks=(searchResult.replacementPath||[])
    .filter(link=>link.linkType==="REPLACEMENT");
  const replacementLink=replacementLinks[0]||null;
  const finalReplacementLink=replacementLinks.at(-1);
  const replacementSourceProduct=replacementLink
    ?await findSource({brandId:replacementLink.sourceBrandId,
      articleNormalized:replacementLink.sourceArticleNormalized})
    :null;
  const replacementSourceCard=replacementSourceProduct&&
    Number(replacementSourceProduct.id)!==Number(searchResult.exactProduct?.id)
    ?await buildCard(replacementSourceProduct,pricingContext,availabilityContext):null;
  const previousCards=await buildPrevious(previousProducts,pricingContext,availabilityContext);
  let family=searchResult.family || [];
  if(storefrontSearch && searchResult.exactProduct && searchResult.numberResolution!=="PREFIX") {
    const exact=searchResult.exactProduct;
    const articles=missingEquivalentArticles(exact,family);
    if(articles.length) {
      const findEquivalents=deps.findEquivalents || (args=>ArticleNumberRepository.findSearchProductsByBrandAndArticles(args));
      const missing=await findEquivalents({brandId:exact.brand_id,articles});
      family=[...new Map([exact,...family,...missing].map(product=>[Number(product.id),product])).values()];
    }
  }
  const familyCards=family.length>1
    ?await buildFamily({
      family,exactProductId:searchResult.exactProduct?.id??null,
      requireEnabledSupplierRule:searchResult.rule==="MERCEDES"&&
        searchResult.numberResolution!=="PREFIX",
      pricingContext,availabilityContext,
    }):[];
  const cards={family:familyCards,productCard,replacementSourceCard,previousNumberCards:previousCards};
  const visible=storefrontSearch
    ?applyEquivalentArticleWarehousePriorities({
      ...cards, previousNumberCards:availablePreviousArticleCards(previousCards),
    })
    :cards;
  const publicResult=await present({requestedLocale,...visible,includeSourceDetails});
  const previousNumberCards=availablePreviousArticleCards(publicResult.previousNumberCards);
  if(!searchResult.found && !previousNumberCards.length) return missingResponse(pricingContext);
  if(!searchResult.found) searchResult={...searchResult,
    found:true,query:article,normalized:searchResult.normalized||article,
    searchedArticle:searchResult.normalized||article,rule:"PREVIOUS_NUMBER",
    exactProduct:null,family:[],replacementPath:[],
  };
  // TXT is a fallback only after checking the visible catalogue stock.
  const visibleCards=[publicResult.productCard,publicResult.replacementSourceCard,
    ...(publicResult.family||[]),...previousNumberCards];
  const anyExistingOffer=visibleCards.some(card=>
    (card?.offers||[]).length>0 ||
    [...(card?.analogs||[]),...(card?.replacements||[])].some(related=>
      (related?.offers||[]).length>0));
  const fallback=specialOrderEnabled&&!anyExistingOffer
    ?await safeSpecialOrderLookup(specialOrder,{article,pricingContext,
      requestedLocale:publicResult.locale,enabled:true})
    :null;
  return {
    found:true,searchResult,productCard,familyCards,publicResult,
    response:{
      success:true,locale:publicResult.locale,query:searchResult.query,
      normalized:searchResult.normalized,
      searchedArticle:searchResult.searchedArticle??searchResult.normalized,
      rule:searchResult.rule,parsed:searchResult.parsed??null,
      family:publicResult.family,productCard:publicResult.productCard,
      previousNumberCards,
      ...(fallback?{specialOrder:fallback}:{}),
      replacement:replacementLink?{
        sourceBrand:replacementLink.sourceBrandName,
        sourceArticle:replacementLink.sourceArticle,
        targetBrand:finalReplacementLink?.targetBrandName,
        targetArticle:finalReplacementLink?.targetArticle,
        sourceProductCard:publicResult.replacementSourceCard
      }:null,
    }
  };
}
